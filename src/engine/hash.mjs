/**
 * src/engine/hash.mjs: the one sha256 hex helper. A leaf with no import of the package, so the router, the batch runner
 * and the reset requests share it without an import loop.
 */
import { createHash } from "node:crypto";

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");
