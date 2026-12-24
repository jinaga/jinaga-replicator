// Purge the posts of one site but its first, from inside the container: as the
// replicator's own database user, over its socket, with its own packages. The
// purge deletes facts and clears the feed log mark, so it needs grants that a
// save does not.
const { createRequire } = require("node:module");
const fromImage = createRequire("/replicator/package.json");
const { PostgresStore } = fromImage("jinaga-server");
const { Pool } = fromImage("pg");

const pool = new Pool({ connectionString: "postgresql://repl@localhost/replicator?host=%2Fvar%2Frun%2Fpostgresql" });
const first = async type => (await pool.query(
  "select f.hash from fact f join fact_type t using (fact_type_id) where t.name = $1 order by f.fact_id limit 1", [type])).rows[0].hash;

(async () => {
  const site = { type: "Blog.Site", hash: await first("Blog.Site") };
  const kept = { type: "Blog.Post", hash: await first("Blog.Post") };
  const count = await new PostgresStore(pool, "public").purgeDescendants(site, [kept]);
  console.log(`purged ${count}`);
  process.exit(count > 0 ? 0 : 1);
})().catch(error => {
  console.log(`failed: ${error.message}`);
  process.exit(1);
});
