/** Run on the Docker host against a backed-up database; never commit the private draft. */
import { readFileSync } from "node:fs";
import { importReviewedProfiles } from "../src/db/payment-profiles";
import { closeDb } from "../src/db/client";

const draftPath = process.argv[2];
if (!draftPath || !process.env.DATABASE_PATH) throw new Error("Usage: DATABASE_PATH=<database> node --import tsx scripts/import-payment-profiles.ts <private-draft>");
try {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- explicit operator-supplied local file, never an HTTP parameter
  const data = readFileSync(draftPath, "utf8");
  if (data.length > 1024 * 1024) throw new Error("Draft exceeds size limit.");
  console.log(JSON.stringify({ importedProfileIds: importReviewedProfiles(JSON.parse(data)) }));
} finally { closeDb(); }
