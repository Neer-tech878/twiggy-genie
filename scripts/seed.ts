import { dbQuery } from "../src/lib/db";
import { seedCatalogueWithClient } from "../src/lib/seed";

async function main() {
  const report = await seedCatalogueWithClient({
    query: (text, params) => dbQuery(text, params),
  });
  console.log("Seed completed successfully:");
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
