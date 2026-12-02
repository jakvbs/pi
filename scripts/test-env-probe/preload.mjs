// Stands for a module that the caller's NODE_OPTIONS preloads (another checkout's source resolver): it records every
// process it is loaded into. scripts/test-env.test.mjs preloads it in place, and a copy from outside the checkout.
import { appendFileSync } from "node:fs";

appendFileSync(process.env.PI_TEST_ENV_PROBE_PRELOADS, `${process.pid}\n`);
