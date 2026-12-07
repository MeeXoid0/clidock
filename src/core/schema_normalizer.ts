import type { CallerToolDefinition } from "../mcp_tool_bridge.ts";

export interface SchemaNormalizationOptions {
  /** Maximum depth when dereferencing `$ref` or nested objects (prevents runaway expansion). */
  maxDepth?: number;
}

export interface SchemaNormalizationResult {
  schema: Record<string, unknown>;
  modified: boolean;
  notes: string[];
}

const STRIPPED_META_KEYS = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "$vocabulary"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function decodeJsonPointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveLocalRef(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map(decodeJsonPointerToken);
  let cur: unknown = root;
  for (const part of parts) {
    if (!isPlainObject(cur) || !(part in cur)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function isNullSchema(node: unknown): boolean {
  if (!isPlainObject(node)) return false;
  if (node.type === "null") return true;
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true;
  if (node.const === null) return true;
  return false;
}

/**
 * Normalizes caller JSON Schemas (from Cursor, Cline, Roo Code, Playwright, GitHub MCP, etc.)
 * into bounded, cycle-safe, provider-compatible JSON Schema objects:
 * - Resolves local `#/$defs/...` and `#/definitions/...` `$ref` pointers with cycle + depth guards.
 * - Strips unsupported draft metadata keys (`$schema`, `$id`, `$defs`, `definitions`).
 * - Collapses nullable `anyOf` / `oneOf` (`[{ type: T }, { type: "null" }]`) and `type: ["T", "null"]`.
 * - Guarantees root object `{ type: "object", properties: {} }`.
 */
export function normalizeToolInputSchema(
  rawSchema: unknown,
  opts: SchemaNormalizationOptions = {},
): SchemaNormalizationResult {
  const maxDepth = Math.max(2, Math.min(32, Math.floor(opts.maxDepth ?? 12)));
  const notes = new Set<string>();
  let modified = false;

  if (!isPlainObject(rawSchema)) {
    return {
      schema: { type: "object", properties: {} },
      modified: true,
      notes: ["synthesized_root_object"],
    };
  }

  const root = rawSchema;

  const visit = (node: unknown, depth: number, activeRefs: Set<string>): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => visit(item, depth, activeRefs));
    }
    if (!isPlainObject(node)) {
      return node;
    }

    if (depth > maxDepth) {
      modified = true;
      notes.add("bounded_max_depth");
      return {
        type: "object",
        ...(typeof node.description === "string" ? { description: node.description } : {}),
      };
    }

    // 1. Resolve local `$ref` with cycle detection
    if (typeof node.$ref === "string") {
      const refStr = node.$ref;
      modified = true;
      if (activeRefs.has(refStr)) {
        notes.add("flattened_recursive_cycle");
        const desc = typeof node.description === "string" ? node.description : `Recursive reference to ${refStr}`;
        return { type: "object", description: desc };
      }
      const target = resolveLocalRef(root, refStr);
      if (isPlainObject(target)) {
        notes.add("inlined_local_ref");
        const nextRefs = new Set(activeRefs);
        nextRefs.add(refStr);
        // Merge sibling keywords (e.g. description) over the dereferenced target
        const merged: Record<string, unknown> = { ...target };
        for (const [k, v] of Object.entries(node)) {
          if (k === "$ref") continue;
          merged[k] = v;
        }
        return visit(merged, depth + 1, nextRefs);
      }
      notes.add("stripped_unresolved_ref");
      const fallback: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref") continue;
        fallback[k] = v;
      }
      if (!fallback.type) fallback.type = "object";
      return visit(fallback, depth + 1, activeRefs);
    }

    // 2. Collapse simple nullable anyOf / oneOf: e.g. [{ type: "string", ... }, { type: "null" }]
    for (const unionKey of ["anyOf", "oneOf"] as const) {
      const variants = node[unionKey];
      if (Array.isArray(variants) && variants.length >= 2) {
        const nonNull = variants.filter((v) => !isNullSchema(v));
        if (nonNull.length === 1 && nonNull.length < variants.length && isPlainObject(nonNull[0])) {
          modified = true;
          notes.add(`simplified_nullable_${unionKey}`);
          const collapsed: Record<string, unknown> = { ...(nonNull[0] as Record<string, unknown>) };
          for (const [k, v] of Object.entries(node)) {
            if (k === unionKey) continue;
            if (k === "description" && typeof v === "string" && !collapsed.description) {
              collapsed.description = v;
            } else if (!(k in collapsed)) {
              collapsed[k] = v;
            }
          }
          return visit(collapsed, depth + 1, activeRefs);
        }
      }
    }

    // 3. Copy and normalize keys
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (STRIPPED_META_KEYS.has(key)) {
        modified = true;
        notes.add(`stripped_${key}`);
        continue;
      }

      if (key === "type" && Array.isArray(value)) {
        const nonNullTypes = value.filter((t): t is string => typeof t === "string" && t !== "null");
        if (nonNullTypes.length === 1) {
          out.type = nonNullTypes[0];
          modified = true;
          notes.add("simplified_nullable_type_array");
          continue;
        }
      }

      if (key === "properties" && isPlainObject(value)) {
        const nextProps: Record<string, unknown> = {};
        for (const [propName, propVal] of Object.entries(value)) {
          nextProps[propName] = visit(propVal, depth + 1, activeRefs);
        }
        out.properties = nextProps;
        continue;
      }

      if (key === "items") {
        out.items = visit(value, depth + 1, activeRefs);
        continue;
      }

      if (key === "additionalProperties" && isPlainObject(value)) {
        out.additionalProperties = visit(value, depth + 1, activeRefs);
        continue;
      }

      if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
        out[key] = value.map((v) => visit(v, depth + 1, activeRefs));
        continue;
      }

      out[key] = isPlainObject(value) ? visit(value, depth + 1, activeRefs) : value;
    }

    // Convert `const` to single-value `enum` for wider provider compatibility
    if ("const" in out && !("enum" in out)) {
      out.enum = [out.const];
      delete out.const;
      modified = true;
      notes.add("converted_const_to_enum");
    }

    return out;
  };

  const normalizedRaw = visit(root, 0, new Set<string>());
  const normalized = isPlainObject(normalizedRaw) ? normalizedRaw : { type: "object", properties: {} };

  if (!normalized.type) {
    normalized.type = "object";
    modified = true;
    notes.add("added_root_type_object");
  }
  if (normalized.type === "object" && !isPlainObject(normalized.properties)) {
    normalized.properties = {};
    modified = true;
    notes.add("added_root_properties");
  }

  return {
    schema: normalized,
    modified,
    notes: [...notes],
  };
}

export function normalizeCallerTools(
  tools: readonly CallerToolDefinition[],
  opts?: SchemaNormalizationOptions,
): { tools: CallerToolDefinition[]; modifiedCount: number; notes: string[] } {
  let modifiedCount = 0;
  const allNotes = new Set<string>();
  const normalizedTools: CallerToolDefinition[] = tools.map((tool) => {
    const res = normalizeToolInputSchema(tool.input_schema, opts);
    if (res.modified) modifiedCount += 1;
    for (const n of res.notes) allNotes.add(n);
    return {
      ...tool,
      input_schema: res.schema,
    };
  });
  return {
    tools: normalizedTools,
    modifiedCount,
    notes: [...allNotes],
  };
}
