"""CI selection, duration balancing and repeat-run reporting (standard library only)."""
import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
import re
import signal
import statistics
import subprocess
import sys
import tempfile

BENCHMARK = "history-bench.spec.ts"
DURATION_FILES = {'chromium': 'durations.json', 'webkit': 'webkit-durations.json', 'phone': 'phone-durations.json'}
E2E_COMMANDS = {'chromium': 'e2e', 'webkit': 'e2e:webkit-desktop', 'phone': 'e2e:phone'}
SUITES = tuple(DURATION_FILES)


def classify(files):
    # Unknown paths, runtime inputs and workflow changes keep the full gate.
    doc_assets = {'.md', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.pdf'}
    helpers = {'scripts/ci/tools.py', 'scripts/ci/test_tools.py',
               'scripts/ci/browser_image.py', 'scripts/ci/test_browser_image.py',
               'scripts/ci/durations.json', 'scripts/ci/webkit-durations.json',
               'scripts/ci/phone-durations.json'}
    code = [path for path in files if not (
        ('/' not in path and path.endswith('.md')) or
        (path.startswith('docs/') and Path(path).suffix in doc_assets))]
    quality = ('docs' if files and not code else
               'ci' if code and all(path in helpers for path in code) else 'full')
    tooling = ('evals/', 'scripts/agent-lanes/', '.claude/skills/', '.agents/skills/')
    tooling_only = bool(code) and all(path.startswith(tooling) for path in code)
    return {'browsers': quality == 'full' and not tooling_only, 'quality': quality}


def partition(files, weights, count):
    if count < 1:
        raise ValueError('Shard count must be positive')
    fallback = statistics.median(weights.values()) if weights else 10
    buckets = [[] for _ in range(count)]
    totals = [0.0] * count
    for file in sorted(set(files), key=lambda file: (-weights.get(file, fallback), file)):
        shard = min(range(count), key=lambda index: (totals[index], index))
        buckets[shard].append(file)
        totals[shard] += weights.get(file, fallback)
    return buckets


def specs_in(report):
    def walk(suite):
        yield from suite.get('specs', [])
        for child in suite.get('suites', []):
            yield from walk(child)
    for suite in report.get('suites', []):
        yield from walk(suite)


def intermittent(reports):
    counts = defaultdict(lambda: {'passed': 0, 'failed': 0})
    for report in reports:
        for spec in specs_in(report):
            for test in spec.get('tests', []):
                location = spec['file'] + (f":{spec['line']}" if 'line' in spec else '')
                project = test.get('projectName') or report.get('_ci_suite', 'chromium')
                name = f"{project} · {location} · {spec['title']}"
                for result in test.get('results', []):
                    status = result['status']
                    if status == 'skipped':
                        continue
                    outcome = 'passed' if status == test.get('expectedStatus', 'passed') else 'failed'
                    counts[name][outcome] += 1
    return [{'test': name, **count} for name, count in sorted(counts.items())
            if count['passed'] and count['failed']]


def changed_files(base, head):
    return subprocess.check_output(
        ['git', 'diff', '--no-renames', '--name-only', '-z', base, head]).decode().strip('\0').split('\0')


def changes(args):
    files = changed_files(args.base, args.head) if args.base and set(args.base) != {'0'} else []
    result = classify([file for file in files if file])
    output = f"browsers={str(result['browsers']).lower()}\nquality={result['quality']}\n"
    print(output, end='')
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as file:
            file.write(output)


def failures(output):
    """Failing tests with where they live, and the scripts npm-run-all says failed."""
    found, inside = [], False
    for line in output.splitlines():
        if re.match(r'\s*(not ok \d+ |✖ )', line) and not re.search(r'# (TODO|SKIP)', line):
            found.append(line)
            inside = True
        elif inside and re.match(r'\s*location: ', line):
            found.append(line)
            inside = False
        elif line.startswith('ERROR: '):
            found.append(line)
        elif line.strip() == '...':
            inside = False
    return found


def check(args):
    # npm-run-all ends with process.exit, which drops whatever is still queued for a
    # pipe. Writes to a file complete first, so collect there and print afterwards.
    with open(args.log, 'wb') as log:
        process = subprocess.Popen(args.run or ['npm', 'run', 'check'], stdout=log,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code, stopped = process.wait(args.timeout), False
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            code, stopped = 124, True
    output = Path(args.log).read_bytes()
    sys.stdout.buffer.write(output)
    if stopped:
        print(f'\nStopped after {args.timeout:g} seconds.')
    if code:
        print('\nFailures:')
        for line in failures(output.decode(errors='replace')):
            print(line)
    sys.stdout.flush()
    return code


def playwright(command, report, extra):
    env = {**os.environ, 'PLAYWRIGHT_JSON_OUTPUT_FILE': str(Path(report).resolve())}
    Path(report).parent.mkdir(parents=True, exist_ok=True)
    return subprocess.run(['npm', '--prefix', 'app', 'run', command, '--',
                           '--reporter=list,json', f'--output=test-results/{Path(report).stem}', *extra], env=env).returncode


def file_filter(file):
    return r'(?:^|/)' + re.escape(file) + '$'


def discover(suite="chromium"):
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / 'discovery.json'
        env = {**os.environ, 'PLAYWRIGHT_JSON_OUTPUT_FILE': str(output)}
        selection = (['--config', 'playwright.webkit.config.ts',
                      '--project=desktop-webkit' if suite == 'webkit' else '--project=iphone-webkit']
                     if suite in {'webkit', 'phone'}
                     else ['--grep-invert', '@perf|@walkthrough-full'])
        subprocess.run(
            ['npm', 'exec', '--', 'playwright', 'test', *selection, '--list',
             '--reporter=json'], cwd='app', env=env, check=True, stdout=subprocess.DEVNULL)
        return json.loads(output.read_text())


def split_discovery(report, suite):
    files = sorted({spec['file'] for spec in specs_in(report)})
    isolated = [file for file in files if suite == 'chromium' and file == BENCHMARK]
    return [file for file in files if file not in isolated], isolated


def isolated(args):
    _, files = split_discovery(discover(), 'chromium')
    if files != [BENCHMARK]:
        raise RuntimeError('Storage benchmark missing from discovery')
    return playwright('e2e', args.report,
                      [*[file_filter(file) for file in files], '--workers=1',
                       f'--repeat-each={args.repeat}'])


def shard(args):
    # Discover tests through Playwright so new specs are always included and config filters apply.
    report = discover(args.suite)
    files, _ = split_discovery(report, args.suite)
    weights = json.loads((Path('scripts/ci') / DURATION_FILES[args.suite]).read_text())
    buckets = partition(files, weights, args.count)
    selected = buckets[args.index - 1]
    print(f'Shard {args.index}/{args.count}: {len(selected)} specs', flush=True)
    if not selected:
        raise RuntimeError('Empty shard: adjust shard count')
    # Playwright treats file arguments as regular expressions.
    return playwright(E2E_COMMANDS[args.suite], args.report,
                      [file_filter(file) for file in selected] +
                      [f'--repeat-each={args.repeat}'])


def report_durations(report):
    durations = defaultdict(float)
    for spec in specs_in(report):
        for test in spec.get('tests', []):
            for result in test.get('results', []):
                durations[spec['file']] += result.get('duration', 0) / 1000
    return dict(durations)


def measured_durations(files, reports):
    current = set(files)
    measured = defaultdict(float)
    for report in reports:
        for file, seconds in report_durations(report).items():
            if file in current:
                measured[file] += seconds
    return dict(measured)


def refresh_durations(files, reports):
    measured = measured_durations(files, reports)
    fallback = statistics.median(measured.values()) if measured else 10
    return {file: round(measured.get(file, fallback), 3) for file in sorted(files)}


def report_paths(paths):
    reports = []
    for name in paths:
        path = Path(name)
        if path.is_dir():
            reports.extend(sorted(path.rglob('*.json')))
        elif path.is_file():
            reports.append(path)
        else:
            raise RuntimeError(f'Playwright report not found: {path}')
    if not reports:
        raise RuntimeError('No Playwright JSON reports found')
    return reports


def refresh(args):
    files = sorted({spec['file'] for spec in specs_in(discover(args.suite))})
    reports = [json.loads(path.read_text()) for path in report_paths(args.reports)]
    weights = refresh_durations(files, reports)
    output = Path(args.output) if args.output else Path('scripts/ci') / DURATION_FILES[args.suite]
    output.write_text(json.dumps(weights, indent=2, sort_keys=True) + '\n')
    measured = len(measured_durations(files, reports))
    print(f'Wrote {len(weights)} durations to {output}: {measured} measured, '
          f'{len(weights) - measured} seeded at the median')
    return 0


def issue(args):
    paths = sorted(Path(args.directory).rglob('*.json'))
    if not paths:
        raise RuntimeError('No repeat-run reports downloaded')
    reports = [{**json.loads(path.read_text()), '_ci_suite': re.sub(r'-\d+$', '', path.stem)}
               for path in paths]
    flakes = intermittent(reports)
    marker = '<!-- browser-repeat-flakes -->'
    body = [marker, 'Browser tests with both passing and failing attempts in the latest diagnostic run.',
            '', f'[Run and artifacts]({args.url})', f'Reports available: {len(paths)}.', '']
    body += [f"- `{item['test']}`: {item['passed']} passed, {item['failed']} failed."
             for item in flakes] or ['Every completed test had consistent results.']
    Path(args.body).write_text('\n'.join(body) + '\n')
    if args.dry_run:
        return 0
    issues = json.loads(subprocess.check_output(
        ['gh', 'issue', 'list', '--repo', args.repo, '--state', 'all', '--search',
         '"browser" in:title', '--json', 'number,body,state', '--limit', '100']))
    existing = next((item for item in issues if marker in item['body']), None)
    if existing:
        subprocess.run(['gh', 'issue', 'edit', str(existing['number']), '--repo', args.repo,
                        '--body-file', args.body], check=True)
        if flakes and existing['state'] == 'CLOSED':
            subprocess.run(['gh', 'issue', 'reopen', str(existing['number']), '--repo', args.repo], check=True)
    elif flakes:
        subprocess.run(['gh', 'issue', 'create', '--repo', args.repo,
                        '--title', 'Browser diagnostic flakes', '--body-file', args.body], check=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    change = commands.add_parser('changes')
    change.add_argument('--base', default='')
    change.add_argument('--head', default='HEAD')
    balance = commands.add_parser('shard')
    balance.add_argument('--index', type=int, required=True)
    balance.add_argument('--suite', choices=SUITES, default='chromium')
    balance.add_argument('--count', type=int, default=10)
    balance.add_argument('--repeat', type=int, default=1)
    balance.add_argument('--report', required=True)
    refresh_command = commands.add_parser(
        'refresh-durations', description='Merge one complete set of Playwright browser reports into a duration table')
    refresh_command.add_argument('--suite', choices=SUITES, default='chromium')
    refresh_command.add_argument('--output')
    refresh_command.add_argument('reports', nargs='+',
                                 help='Playwright JSON reports or artifact directories '
                                      'from one complete browser-report set')
    quiet = commands.add_parser('isolated')
    quiet.add_argument('--repeat', type=int, default=1)
    quiet.add_argument('--report', required=True)
    flake_issue = commands.add_parser('issue')
    flake_issue.add_argument('--directory', required=True)
    flake_issue.add_argument('--url', required=True)
    flake_issue.add_argument('--repo', default=os.environ.get('GITHUB_REPOSITORY'))
    flake_issue.add_argument('--body', default='/tmp/browser-flakes.md')
    flake_issue.add_argument('--dry-run', action='store_true')
    gate = commands.add_parser('check', description='Run the quality gate and name what failed')
    gate.add_argument('--log', required=True)
    gate.add_argument('--timeout', type=float, default=17 * 60, help='seconds')
    gate.add_argument('run', nargs='*', help='command to run instead of npm run check')
    args = parser.parse_args()
    if args.command == 'check':
        return check(args)
    if args.command == 'changes':
        changes(args)
        return 0
    return {'shard': shard, 'isolated': isolated, 'issue': issue, 'refresh-durations': refresh}[args.command](args)


if __name__ == '__main__':
    sys.exit(main())
