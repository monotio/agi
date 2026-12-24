import re
import json
import math
import os
import subprocess
import sys
from pathlib import Path
import tempfile
from unittest.mock import patch
import unittest
from types import SimpleNamespace

from tools import (classify, changed_files, partition, intermittent, file_filter, discover,
                   split_discovery, issue, shard, main)


class Changes(unittest.TestCase):
    def test_docs_and_media_assets_skip_browsers(self):
        self.assertFalse(classify(['README.md', 'docs/media/play.png'])['browsers'])
        self.assertFalse(classify(['guide.md', 'docs/testing.md'])['browsers'])
        self.assertEqual(classify(['README.md'])['quality'], 'docs')

    def test_capture_code_and_empty_diff_run_browsers(self):
        for files in [[], ['docs/media/capture.ts'], ['docs/media/capture.py'],
                      ['docs/example.json'], ['app/src/App.vue'], ['app/src/help/content.md'],
                      ['.github/workflows/ci.yml'], ['scripts/ci/playwright-image.txt'],
                      ['package-lock.json'], ['scripts/ci/new-helper.py']]:
            self.assertTrue(classify(files)['browsers'])
            self.assertEqual(classify(files)['quality'], 'full')

    def test_known_ci_helpers_use_their_own_gate(self):
        files = ['scripts/ci/tools.py', 'scripts/ci/test_tools.py', 'scripts/ci/phone-durations.json',
                 'docs/testing.md']
        self.assertEqual(classify(files), {'browsers': False, 'quality': 'ci'})
        self.assertEqual(classify(files + ['src/runtime/engine.ts'])['quality'], 'full')

    def test_pure_eval_and_agent_tooling_skip_browsers_but_keep_unit_coverage(self):
        tooling = ['evals/tests/genesis.test.ts', 'evals/package.json',
                   'scripts/agent-lanes/run-lane.sh', 'scripts/agent-lanes/status.mjs',
                   '.claude/skills/ask-expert/SKILL.md', '.agents/skills/ask-expert/SKILL.md']
        for file in tooling:
            with self.subTest(file=file):
                self.assertEqual(classify([file]), {'browsers': False, 'quality': 'full'})
        self.assertEqual(classify(tooling + ['docs/testing.md']),
                         {'browsers': False, 'quality': 'full'})

    def test_tooling_path_boundaries_and_runtime_inputs_keep_browser_coverage(self):
        for file in ['evalsfoo/example.ts', 'scripts/agent-lanes.md', 'scripts/agent-lanes-other/run.sh',
                     '.claude/settings.json', '.agents/other/file.md', 'src/runtime/engine.ts',
                     'app/src/App.vue', 'games/adventure-department/logic.ts',
                     'package.json', 'package-lock.json', 'scripts/check-bundle-budget.ts']:
            with self.subTest(file=file):
                self.assertEqual(classify([file]), {'browsers': True, 'quality': 'full'})
        mixed = ['evals/tests/genesis.test.ts', 'scripts/agent-lanes/run-lane.sh', 'src/runtime/engine.ts']
        self.assertEqual(classify(mixed), {'browsers': True, 'quality': 'full'})

    def test_test_only_changes_keep_full_coverage(self):
        for file in ['test/fixtures.test.ts', 'app/test/game-library.test.ts',
                     'app/e2e/workspace-launch.spec.ts', 'app/production/smoke.spec.ts']:
            self.assertEqual(classify([file]), {'browsers': True, 'quality': 'full'})

    def test_renaming_code_to_documentation_keeps_the_code_deletion_visible(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args):
                return subprocess.check_output(
                    ['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', *args],
                    cwd=directory, stderr=subprocess.DEVNULL)
            git('init')
            Path(directory, 'engine.ts').write_text('original code\n')
            git('add', '.')
            git('commit', '-m', 'Initial fixture')
            git('mv', 'engine.ts', 'guide.md')
            git('commit', '-m', 'Move fixture')
            read = subprocess.check_output
            with patch('tools.subprocess.check_output',
                       side_effect=lambda command: read(command, cwd=directory)):
                files = changed_files('HEAD~', 'HEAD')
            self.assertIn('engine.ts', files)
            self.assertEqual(classify(files)['quality'], 'full')


class Shards(unittest.TestCase):
    def test_recorded_weights_are_finite_nonnegative_numbers(self):
        for filename in ['durations.json', 'webkit-durations.json', 'phone-durations.json']:
            weights = json.loads(Path(__file__).with_name(filename).read_text())
            self.assertTrue(weights)
            for name, seconds in weights.items():
                with self.subTest(file=filename, spec=name):
                    self.assertEqual(Path(name).name, name)
                    self.assertTrue(name.endswith('.spec.ts'))
                    self.assertIsInstance(seconds, (int, float))
                    self.assertTrue(math.isfinite(seconds) and seconds >= 0)

    def test_discovery_keeps_the_run_report_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            run_report = Path(directory) / 'run.json'
            run_report.write_text('original run report')
            report = {'suites': [{'specs': [{'file': 'new.spec.ts'}]}]}

            def fake_playwright(*args, **kwargs):
                env = kwargs.get('env', os.environ)
                Path(env['PLAYWRIGHT_JSON_OUTPUT_FILE']).write_text(json.dumps(report))
                return b''

            with patch.dict(os.environ, {'PLAYWRIGHT_JSON_OUTPUT_FILE': str(run_report)}), \
                    patch('tools.subprocess.check_output', side_effect=fake_playwright), \
                    patch('tools.subprocess.run', side_effect=fake_playwright):
                self.assertEqual(discover(), report)
                self.assertEqual(run_report.read_text(), 'original run report')


    def test_filters_select_exact_files_with_similar_names(self):
        pattern = re.compile(file_filter('menu-flow.spec.ts'))
        self.assertTrue(pattern.search('/repo/app/e2e/menu-flow.spec.ts'))
        self.assertFalse(pattern.search('/repo/app/e2e/studio-menu-flow.spec.ts'))


    def test_isolated_benchmark_and_shards_keep_every_file(self):
        report = {'suites': [{'specs': [{'file': file} for file in
                  ['history-bench.spec.ts', 'ordinary.spec.ts', 'new.spec.ts']]}]}
        ordinary, isolated = split_discovery(report, 'chromium')
        self.assertEqual(ordinary, ['new.spec.ts', 'ordinary.spec.ts'])
        self.assertEqual(isolated, ['history-bench.spec.ts'])
        self.assertEqual(split_discovery(report, 'webkit'),
                         (['history-bench.spec.ts', 'new.spec.ts', 'ordinary.spec.ts'], []))

    def test_balances_durations_and_keeps_every_file_once(self):
        buckets = partition(['a', 'b', 'c', 'd', 'e', 'f'],
                            {'a': 12, 'b': 11, 'c': 10, 'd': 3, 'e': 2, 'f': 1}, 3)
        self.assertEqual(buckets, [['a', 'f'], ['b', 'e'], ['c', 'd']])
        self.assertEqual(sorted(sum(buckets, [])), list('abcdef'))

    def test_new_specs_receive_a_weight_and_stable_assignment(self):
        self.assertEqual(partition(['new', 'known'], {'known': 10}, 2),
                         partition(['known', 'new'], {'known': 10}, 2))

    def test_phone_shard_discovers_the_phone_project_and_uses_phone_durations(self):
        report = {'suites': [{'specs': [{'file': file} for file in
                  ['alpha.spec.ts', 'beta.spec.ts', 'gamma.spec.ts']]}]}
        captured = {}

        def fake_run(command, **kwargs):
            captured['discovery_command'] = command
            env = kwargs.get('env', os.environ)
            Path(env['PLAYWRIGHT_JSON_OUTPUT_FILE']).write_text(json.dumps(report))
            return subprocess.CompletedProcess(command, 0)

        def fake_partition(files, weights, count):
            captured['weights'] = weights
            return [[files[0]], [], []]

        def fake_playwright(command, report_path, extra):
            captured['command'] = command
            captured['extra'] = extra
            return 0

        args = SimpleNamespace(index=1, count=3, repeat=2, report='phone.json', suite='phone')
        with patch('tools.subprocess.run', side_effect=fake_run), \
                patch('tools.partition', side_effect=fake_partition), \
                patch('tools.playwright', side_effect=fake_playwright), patch('builtins.print'):
            self.assertEqual(shard(args), 0)
        self.assertIn('--project=iphone-webkit', captured['discovery_command'])
        self.assertIn('--config', captured['discovery_command'])
        self.assertIn('playwright.webkit.config.ts', captured['discovery_command'])
        self.assertEqual(captured['weights'],
                         json.loads(Path(__file__).with_name('phone-durations.json').read_text()))
        self.assertEqual(captured['command'], 'e2e:phone')
        self.assertIn(file_filter('alpha.spec.ts'), captured['extra'])
        self.assertIn('--repeat-each=2', captured['extra'])

    def test_phone_duration_shards_are_time_balanced(self):
        weights = json.loads(Path(__file__).with_name('phone-durations.json').read_text())
        self.assertTrue(weights)
        buckets = partition(sorted(weights), weights, 3)
        totals = [sum(weights[file] for file in bucket) for bucket in buckets]
        mean = sum(weights.values()) / 3
        self.assertLessEqual(max(totals) - min(totals), mean * 0.1)


class Durations(unittest.TestCase):
    def write_report(self, path, rows):
        report = {'suites': [{'specs': [
            {'file': file, 'title': file,
             'tests': [{'results': [{'status': status, 'duration': duration}]}]}
            for file, duration, status in rows]}]}
        path.write_text(json.dumps(report))

    def test_refresh_durations_sums_split_shards_sorts_seeds_and_prunes(self):
        with tempfile.TemporaryDirectory() as directory:
            first_dir = Path(directory, 'browser-report-chromium-1')
            first_dir.mkdir()
            first = first_dir / 'chromium-1.json'
            second = Path(directory, 'chromium-2.json')
            self.write_report(first, [('a.spec.ts', 1000, 'passed'),
                                      ('a.spec.ts', 3000, 'passed'),
                                      ('b.spec.ts', 0, 'skipped'),
                                      ('history-bench.spec.ts', 2000, 'passed'),
                                      ('stale.spec.ts', 9000, 'passed')])
            self.write_report(second, [('a.spec.ts', 6000, 'passed')])
            output = Path(directory, 'durations.json')
            discovery = {'suites': [{'specs': [{'file': file} for file in
                         ['new.spec.ts', 'b.spec.ts', 'a.spec.ts', 'Z.spec.ts', 'history-bench.spec.ts']]}]}
            argv = ['tools.py', 'refresh-durations', '--suite', 'chromium',
                    '--output', str(output), str(first_dir), str(second)]
            with patch('tools.discover', return_value=discovery), patch('sys.argv', argv), \
                    patch('builtins.print'):
                self.assertEqual(main(), 0)
            refreshed = json.loads(output.read_text())
            self.assertEqual(refreshed, {'Z.spec.ts': 2.0, 'a.spec.ts': 10.0,
                                         'b.spec.ts': 0.0, 'history-bench.spec.ts': 2.0,
                                         'new.spec.ts': 2.0})
            self.assertEqual(list(refreshed), ['Z.spec.ts', 'a.spec.ts', 'b.spec.ts',
                                               'history-bench.spec.ts', 'new.spec.ts'])


class Flakes(unittest.TestCase):
    def test_group_ten_merges_with_other_chromium_groups(self):
        with tempfile.TemporaryDirectory() as directory:
            for index, status in [(1, 'passed'), (10, 'failed')]:
                report = {'suites': [{'specs': [{'file': 'a.spec.ts', 'title': 'mixed',
                          'tests': [{'results': [{'status': status}]}]}]}]}
                Path(directory, f'chromium-{index}.json').write_text(json.dumps(report))
            body = Path(directory, 'issue.md')
            with patch('builtins.print'):
                issue(SimpleNamespace(directory=directory, body=str(body),
                                      url='https://example.test/run', dry_run=True))
            self.assertIn('chromium · a.spec.ts · mixed', body.read_text())

    def test_reports_only_mixed_results_across_repetitions(self):
        def spec(title, statuses, expected='passed'):
            return {'file': 'e2e/a.spec.ts', 'title': title,
                    'tests': [{'projectName': 'chromium', 'expectedStatus': expected,
                               'results': [{'status': status}]} for status in statuses]}
        report = {'suites': [{'specs': [spec('mixed', ['passed', 'failed', 'passed']),
                                      spec('broken', ['failed', 'failed']),
                                      spec('good', ['passed', 'passed']),
                                      spec('skipped', ['skipped']),
                                      spec('expected failure', ['failed', 'failed'], 'failed')]}]}
        self.assertEqual(intermittent([report]),
                         [{'test': 'chromium · e2e/a.spec.ts · mixed', 'passed': 2, 'failed': 1}])

    def test_identical_titles_at_different_lines_are_separate_tests(self):
        report = {'suites': [{'specs': [
            {'file': 'a.spec.ts', 'line': line, 'title': 'same',
             'tests': [{'results': [{'status': status}]}]}
            for line, status in [(10, 'passed'), (20, 'failed')]]}]}
        self.assertEqual(intermittent([report]), [])

    def test_merges_repeated_specs_and_nested_suites(self):
        def report(status):
            return {'suites': [{'suites': [{'specs': [{'file': 'e2e/a.spec.ts', 'title': 'test',
                    'tests': [{'projectName': 'webkit', 'results': [{'status': status}]}]}]}]}]}
        self.assertEqual(len(intermittent([report('passed'), report('timedOut')])), 1)


class Checks(unittest.TestCase):
    def check(self, script, timeout=60):
        # CI reads the step through a pipe, so the helper's own output is captured the same way.
        with tempfile.TemporaryDirectory() as directory:
            return subprocess.run(
                [sys.executable, str(Path(__file__).with_name('tools.py')), 'check',
                 '--log', str(Path(directory) / 'check.log'), '--timeout', str(timeout),
                 '--', 'node', '-e', script],
                capture_output=True, text=True, timeout=120)

    def test_a_failing_test_is_named_after_output_longer_than_a_pipe_buffer(self):
        # Node drops queued pipe output on process.exit, as the gate's runner does.
        result = self.check(
            "process.stdout.write('ok 1 - filler\\n'.repeat(20000));"
            "process.stdout.write(['not ok 2 - the broken rule', '  ---', '  duration_ms: 1',"
            "  \"  location: '/repo/app/test/broken.test.ts:5:1'\", '  ...',"
            "  'not ok 3 - planned # TODO', 'ERROR: \"test:app\" exited with 1.', ''].join('\\n'));"
            "process.exit(3)")
        self.assertEqual(result.returncode, 3)
        summary = result.stdout.split('Failures:\n')[1]
        self.assertEqual(summary.splitlines(), [
            'not ok 2 - the broken rule',
            "  location: '/repo/app/test/broken.test.ts:5:1'",
            'ERROR: "test:app" exited with 1.'])
        self.assertEqual(result.stdout.count('ok 1 - filler\n'), 20000)

    def test_a_passing_check_prints_its_output_and_no_summary(self):
        result = self.check("console.log('all good')")
        self.assertEqual((result.returncode, result.stdout), (0, 'all good\n'))

    def test_a_hung_check_is_stopped_with_its_output_printed(self):
        result = self.check("console.log('started'); setInterval(() => {}, 1000)", timeout=2)
        self.assertEqual(result.returncode, 124)
        self.assertIn('started\n', result.stdout)
        self.assertIn('Stopped after 2 seconds.', result.stdout)


if __name__ == '__main__':
    unittest.main()
