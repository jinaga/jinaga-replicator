import { promises as fs } from "fs";
import { Trace } from "jinaga";

// In the Docker image, start.sh starts PostgreSQL and then applies
// jinaga-server's setup.sql, which upgrades the schema of a data folder written
// by an earlier version. The replicator is started alongside it, so /health and
// /ready answer for the whole of that window, but it must not open the fact
// store until the schema is final: jinaga-server reads the edge-order
// constraint once, on the first feed, and keeps the answer for the life of the
// store.
//
// start.sh names a marker file in JINAGA_DATABASE_SETUP_MARKER and writes it
// once setup has finished, whatever the outcome, with one word saying how it
// went. Outside the image (npm run dev, or a replicator pointed at an external
// database) the variable is unset and there is nothing to wait for.

const pollIntervalMs = 250;
const checkIntervalMs = 5_000;

export async function waitForDatabaseSetup(marker: string | undefined = process.env.JINAGA_DATABASE_SETUP_MARKER): Promise<void> {
  if (!marker) {
    return;
  }
  let logged = false;
  while (true) {
    let outcome: string;
    try {
      outcome = (await fs.readFile(marker, "utf8")).trim();
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      if (!logged) {
        Trace.info("Waiting for the database setup to finish.");
        logged = true;
      }
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      continue;
    }
    if (outcome === "failed") {
      // A server on the schema of an earlier version may refuse every save, so
      // the replicator stays down and says why rather than reporting ready.
      // The exception is a replicator whose connection string is given:
      // start.sh upgrades only the image's own database, which that
      // replicator may not use. waitForDatabase checks the one it does use.
      if (!process.env.JINAGA_POSTGRESQL) {
        throw new Error("The database setup failed. See the setup output above.");
      }
      Trace.warn("The setup of the image's own database failed. See the setup output above.");
    }
    else {
      Trace.info(`Database setup ${outcome}.`);
    }
    return;
  }
}

// Wait until the database has what this version of jinaga-server needs. The
// check reads the catalog and changes nothing. It is what stops a replicator
// from reporting ready and then refusing every save, when an external database
// has not been upgraded or JINAGA_SKIP_DATABASE_SETUP is set.
//
// It is retried rather than fatal. A database that is briefly unreachable while
// the replicator starts must not keep it down, and one that is upgraded while
// the replicator waits is picked up without a restart.
export async function waitForDatabase(check: () => Promise<void>): Promise<void> {
  let lastMessage: string | undefined;
  while (true) {
    try {
      await check();
      if (lastMessage !== undefined) {
        Trace.info("The database is ready.");
      }
      return;
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastMessage) {
        Trace.warn(`The database is not ready, so the replicator is not serving. Checking again every ${checkIntervalMs / 1000} seconds. ${message}`);
        lastMessage = message;
      }
      await new Promise(resolve => setTimeout(resolve, checkIntervalMs));
    }
  }
}
