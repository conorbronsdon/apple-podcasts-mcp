import { z } from "zod";

/**
 * A tool input schema that refuses arguments it does not know.
 *
 * By default zod drops unknown keys, so a mistyped filter would return an
 * unfiltered answer that looks filtered. The names are read from the schema
 * that failed, not from `shape`, so a schema extended later (agent feedback
 * adds `intent`) lists its own arguments.
 */
export function strictInput<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const unknown = issue.keys.map((k) => JSON.stringify(k)).join(", ");
      const valid = Object.keys((issue.inst as unknown as z.ZodObject).shape);
      return `Unknown argument${issue.keys.length > 1 ? "s" : ""} ${unknown}. ${
        valid.length
          ? `Valid arguments: ${valid.join(", ")}.`
          : "This tool takes no arguments."
      } Nothing was run.`;
    },
  });
}
