/**
 * Validates tool arguments against the JSON Schema subset used by the tool
 * catalog. Anthropic tools are sent non-strict (see toolTransport.ts), so this
 * is the authoritative check before any handler mutates session state. The
 * supported keywords are exactly those the catalog uses: type (including
 * union arrays), properties, required, additionalProperties, items, enum,
 * minimum, maximum, exclusiveMinimum, exclusiveMaximum, minItems, maxItems,
 * minLength, maxLength, pattern. test/schema-validate.test.ts checks that the
 * catalog uses no other keywords.
 */
/**
 * Fills omitted required-nullable properties with null, recursively along the
 * schema, so handlers see the same shape strict providers deliver. Returns a
 * new value; the input is not mutated.
 */
export function normalizeToolArguments<T>(schema: unknown, value: T): T {
  if (!schema || typeof schema !== "object") return value;
  const s = schema as Record<string, unknown>;
  if (Array.isArray(value))
    return value.map((item) => normalizeToolArguments(s["items"], item)) as T;
  if (!value || typeof value !== "object") return value;
  const props = (s["properties"] ?? {}) as Record<string, unknown>;
  // Spread copies a JSON "__proto__" key as an own data property; assigning
  // it onto {} would instead hit the prototype setter and hide the key.
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  // Where the schema has `title` and no `name`, a sent `name` is the title.
  // Opus names plan rooms that way, and beside a real title leaves a stray
  // `name` ("", "x", a shorter title) in one room of every plan. The title
  // stands; a room has nowhere else a name could belong.
  if (
    Object.hasOwn(props, "title") &&
    !Object.hasOwn(props, "name") &&
    Object.hasOwn(out, "name")
  ) {
    if (!Object.hasOwn(out, "title")) out["title"] = out["name"];
    delete out["name"];
  }
  for (const [key, item] of Object.entries(out))
    if (Object.hasOwn(props, key)) out[key] = normalizeToolArguments(props[key], item);
  for (const key of Array.isArray(s["required"]) ? s["required"] : [])
    if (!Object.hasOwn(out, key) && nullable(props[key])) out[key] = null;
  return out as T;
}

/** The one gate for a model's arguments: repaired, then checked before anything reads them. */
export function prepareToolArguments(schema: unknown, value: Record<string, unknown>) {
  const args = normalizeToolArguments(schema, value);
  return { args, problems: [...new Set(validateToolArguments(schema, args))].join(" ") };
}

export function validateToolArguments(schema: unknown, value: unknown): string[] {
  const errors: string[] = [];
  check(schema, value, "", errors);
  return errors;
}

function nullable(schema: unknown): boolean {
  const type =
    schema && typeof schema === "object" ? (schema as Record<string, unknown>)["type"] : undefined;
  return Array.isArray(type) && type.includes("null");
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function check(schema: unknown, value: unknown, path: string, errors: string[]): void {
  if (!schema || typeof schema !== "object") return;
  const s = schema as Record<string, unknown>;
  const label = path || "arguments";
  const allowed = s["type"] === undefined ? [] : Array.isArray(s["type"]) ? s["type"] : [s["type"]];
  const actual = typeOf(value);
  if (allowed.length) {
    const ok = allowed.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!ok) {
      errors.push(`${label} must be ${allowed.join(" or ")}, got ${actual}.`);
      return;
    }
  }
  if (Array.isArray(s["enum"]) && !s["enum"].some((e) => e === value))
    errors.push(`${label} must be one of ${JSON.stringify(s["enum"])}.`);
  if (typeof value === "number") {
    if (typeof s["minimum"] === "number" && value < s["minimum"])
      errors.push(`${label} must be >= ${s["minimum"]}, got ${value}.`);
    if (typeof s["maximum"] === "number" && value > s["maximum"])
      errors.push(`${label} must be <= ${s["maximum"]}, got ${value}.`);
    if (typeof s["exclusiveMinimum"] === "number" && value <= s["exclusiveMinimum"])
      errors.push(`${label} must be > ${s["exclusiveMinimum"]}, got ${value}.`);
    if (typeof s["exclusiveMaximum"] === "number" && value >= s["exclusiveMaximum"])
      errors.push(`${label} must be < ${s["exclusiveMaximum"]}, got ${value}.`);
  }
  if (typeof value === "string") {
    if (typeof s["minLength"] === "number" && value.length < s["minLength"])
      errors.push(`${label} must have at least ${s["minLength"]} characters.`);
    if (typeof s["maxLength"] === "number" && value.length > s["maxLength"])
      errors.push(`${label} must have at most ${s["maxLength"]} characters.`);
    if (typeof s["pattern"] === "string" && !new RegExp(s["pattern"]).test(value))
      errors.push(`${label} must match ${s["pattern"]}.`);
  }
  if (Array.isArray(value)) {
    if (typeof s["minItems"] === "number" && value.length < s["minItems"])
      errors.push(`${label} must have at least ${s["minItems"]} items.`);
    if (typeof s["maxItems"] === "number" && value.length > s["maxItems"])
      errors.push(`${label} must have at most ${s["maxItems"]} items.`);
    if (s["items"]) value.forEach((item, i) => check(s["items"], item, `${label}[${i}]`, errors));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s["properties"] ?? {}) as Record<string, unknown>;
    // The catalog lists every property as required and marks optional ones
    // nullable (strict-mode convention). normalizeToolArguments fills a
    // missing nullable field with null, so only non-nullable omissions are
    // errors.
    for (const key of Array.isArray(s["required"]) ? s["required"] : [])
      if (!Object.hasOwn(obj, key) && !nullable(props[key]))
        errors.push(`${label}.${key} is required.`);
    for (const [key, item] of Object.entries(obj)) {
      const child = path ? `${path}.${key}` : key;
      if (Object.hasOwn(props, key)) check(props[key], item, child, errors);
      // Naming the accepted fields turns a guessed name (a room's `name` for
      // its `title`) into a one-step correction.
      else if (s["additionalProperties"] === false)
        errors.push(`${child} is not a known field (fields: ${Object.keys(props).join(", ")}).`);
      else if (s["additionalProperties"] && typeof s["additionalProperties"] === "object")
        check(s["additionalProperties"], item, child, errors);
    }
  }
}
