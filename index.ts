import shutdownTelemetry from "./telemetry/initialize";

import express = require("express");
import * as http from "http";
import { exceptContentRoutes, JinagaServer, JinagaServerInstance } from "jinaga-server";
import { authenticate, loadAuthenticationConfigurations } from "./authenticate";
import { readAuthenticationRealm } from "./authenticationRealm";
import { readFeedLog } from "./feedLog";
import { findUpstreamReplicators } from "./findUpstreamReplicators";
import { waitForDatabase, waitForDatabaseSetup } from "./databaseSetup";
import { initializeHealthCheck, livenessHandler, notReadyReason, readinessHandler, setInitializationFailed, setReady, setWaitingForDatabase, setWaitingForDatabaseSetup, shutdownHealthCheck } from "./health";
import { loadPolicies } from "./loadPolicies";
import { readMaxSaveLineBytes } from "./saveLineLimit";
import { loadSubscriptions, runSubscriptions } from "./subscriptions";
import { createPolicyReloader } from "./policyReloader";
import { readLogLevel } from "./telemetry/logLevel";
import { startTracer } from "./telemetry/tracer";
import process = require("process");
import { RuleSet, Trace } from "jinaga";

// Grace period before a superseded replicator instance is torn down, so that
// requests still in flight against the old rules can finish before its
// database pools are closed.
const RELOAD_GRACE_MS = 30_000;

startTracer();

// The trace level is set right after the tracer, so it governs every line that
// follows, including the startup lines written before JinagaServer.create. An
// invalid LOG_LEVEL is held here and thrown as the first step of
// initialization, so it is reported the same way as a malformed .policy file:
// the process stays up and /ready answers "initialization failed".
let logLevelError: unknown;
try {
  Trace.setLevel(readLogLevel());
}
catch (error) {
  logLevelError = error;
}

process.on('SIGINT', async () => {
  console.log("\n\nStopping replicator\n");
  await shutdownHealthCheck();
  await shutdownTelemetry();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log("\n\nStopping replicator\n");
  await shutdownHealthCheck();
  await shutdownTelemetry();
  process.exit(0);
});

const app = express();
const server = http.createServer(app);

server.on('clientError', (err: Error & { code?: string }, socket) => {
  if (err.code === 'ECONNRESET') {
    // Connection reset by peer, just end the socket gracefully.
    Trace.warn('Client error, ECONNRESET');
    socket.end();
  } else {
    // For other errors, send a generic bad request response.
    Trace.warn('Client error, bad request');
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  }
});
// A rejection that escapes a handler is logged rather than fatal: exiting here
// would turn one stray promise into a container restart loop. Re-wrapping an
// Error would discard its stack, so the original is reported as-is when there
// is one, and only a non-Error reason is wrapped for Trace.error.
process.on('unhandledRejection', (reason, promise) => {
  Trace.error(reason instanceof Error
    ? reason
    : new Error(`Unhandled Rejection at: ${promise}, reason: ${reason}`));
});

app.set('port', process.env.PORT || 8080);
// The content write route reads an object's bytes from the request stream, so a
// body parser that ran first would consume the upload and leave the route with
// nothing to store. exceptContentRoutes matches every path under /jinaga except
// the content routes, so every other route keeps its parsers.
app.use(exceptContentRoutes('/jinaga'), express.json());
app.use(exceptContentRoutes('/jinaga'), express.text());

// Health and readiness endpoints are registered before the server starts
// listening so that orchestrators can probe the replicator throughout startup.
// Liveness reports the process is alive immediately; readiness stays 503 until
// initialization completes and PostgreSQL is reachable.
app.get('/health', livenessHandler);
app.get('/ready', readinessHandler);

// The handler chain that serves /jinaga, assigned once initialization succeeds.
// It is composed rather than mounted so that the route itself exists from the
// moment the server starts listening.
let jinagaHandler: express.RequestHandler | undefined;

// /jinaga is mounted up front, before initialization has had a chance to fail.
// Registering the route only after initialization would leave Express answering
// 404 "Cannot POST /jinaga/save" for the entire startup window and forever after
// a failed start, which a caller cannot distinguish from a URL typo or a routing
// mistake. Answering 503 with the same body /ready reports says instead: this
// endpoint is real, it just isn't serving yet, and here is why.
app.use('/jinaga', (req, res, next) => {
  const handler = jinagaHandler;
  if (!handler) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Retry-After', '5');
    res.status(503).json({ status: "not ready", reason: notReadyReason() });
    return;
  }
  handler(req, res, next);
});

// Errors passed to next() land here. jinaga-server 3.7.5 handles the errors
// raised inside its own routes, so what reaches this handler is what escapes
// everything else — chiefly authenticate()'s next(error). Express's default
// handler would put the stack trace in the response body whenever NODE_ENV is
// not "production", so this replaces it with a fixed string and keeps the
// detail server-side.
app.use((error: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  Trace.error(error instanceof Error ? error : new Error(String(error)));
  if (res.headersSent) {
    next(error);
    return;
  }
  res.set('Access-Control-Allow-Origin', '*');
  res.set('X-Content-Type-Options', 'nosniff');
  // Without an explicit type, res.send of a string makes Express infer
  // text/html and label an error body as markup.
  res.type("text");
  res.status(500).send("Internal server error");
});

// The connection to the PostgreSQL inside the image: the application user and
// database it creates, over the socket directory the postgres image uses. They
// are fixed, as they were in the TCP default this replaces, so that changing
// what the schema upgrade targets does not change what the replicator opens.
function defaultConnectionString(): string {
  return 'postgresql://repl@localhost/replicator?host=%2Fvar%2Frun%2Fpostgresql';
}

async function initializeReplicator() {
  if (logLevelError) {
    throw logLevelError;
  }

  // The image's PostgreSQL accepts connections on its unix socket only, and
  // trusts the application user there, so the default carries no password.
  const pgConnection = process.env.JINAGA_POSTGRESQL || defaultConnectionString();
  const policiesPath = process.env.JINAGA_POLICIES || 'policies';
  const authenticationPath = process.env.JINAGA_AUTHENTICATION || 'authentication';
  const subscriptionPath = process.env.JINAGA_SUBSCRIPTIONS || 'subscriptions';
  const { configs, allowAnonymous } = await loadAuthenticationConfigurations(authenticationPath);
  const authenticationRealm = readAuthenticationRealm();
  const subscriptions = await loadSubscriptions(subscriptionPath);

  const upstreamReplicators = findUpstreamReplicators();
  const maxSaveLineBytes = readMaxSaveLineBytes();
  const feedLog = readFeedLog();
  if (feedLog) {
    Trace.info("The feed log is enabled. No other replicator with a feed log may use this database.");
  }
  // The directory that holds uploaded content objects. Unset or empty, the
  // content routes are not mounted and a policy's content section has no effect.
  const contentDirectory = process.env.JINAGA_CONTENT || undefined;

  function buildInstance(ruleSet: RuleSet | undefined): JinagaServerInstance {
    return JinagaServer.create({
      pgStore: pgConnection,
      pgKeystore: pgConnection,
      upstreamReplicators: upstreamReplicators,
      authorization: ruleSet ? a => ruleSet.authorizationRules : undefined,
      distribution: ruleSet ? d => ruleSet.distributionRules : undefined,
      purgeConditions: ruleSet ? p => ruleSet.purgeConditions : undefined,
      maxSaveLineBytes,
      feedLog,
      contentDeclarations: contentDirectory ? ruleSet?.contentDeclarations : undefined,
      contentDirectory
    });
  }

  const ruleSet = await loadPolicies(policiesPath);

  // Configuration errors above are reported at once. Only the fact store waits
  // for start.sh to finish upgrading the schema.
  setWaitingForDatabaseSetup(true);
  try {
    await waitForDatabaseSetup();
  }
  finally {
    setWaitingForDatabaseSetup(false);
  }

  // The active replicator instance plus the disposer for the subscriptions
  // attached to its fact manager. Reloading rebuilds this and swaps it in.
  let current: RunningReplicator = { instance: buildInstance(ruleSet), stopSubscriptions: () => { } };

  // Do not serve from a database that lacks what jinaga-server needs.
  setWaitingForDatabase(true);
  try {
    await waitForDatabase(() => current.instance.ready());
  }
  finally {
    setWaitingForDatabase(false);
  }

  // Attach the initial subscriptions before mounting /jinaga. In the
  // listen-first model the server is already accepting connections, so mounting
  // /jinaga is what first makes a policy reload reachable; attaching here keeps
  // the initial subscriptions from ever being started twice.
  current.stopSubscriptions = runSubscriptions(subscriptions, current.instance.factManager);

  // When hot-reload is enabled, each request cheaply checks whether the policy
  // files on disk have changed (by stat, so it works over network mounts where
  // filesystem-change events are not delivered) and rebuilds in the background
  // if so. A stat-on-read check adds no poll loop while idle and needs no
  // cross-replica coordination. Default off, so production behavior is unchanged.
  const checkForPolicyChanges = process.env.JINAGA_POLICIES_WATCH === 'true'
    ? await createPolicyReloader({
        path: policiesPath,
        onChange: () => reloadPolicies(policiesPath, buildInstance, subscriptions,
          () => current,
          replicator => { current = replicator; })
      })
    : undefined;

  // A stable wrapper serves /jinaga and delegates to the active handler.
  // Reloading the policies rebuilds the instance and swaps it in so that
  // subsequent requests enforce the new rules; in-flight requests finish against
  // the old handler (eventually consistent).
  //
  // Authentication and delegation are composed into a single handler so that the
  // gate mounted at /jinaga can adopt the whole chain in one assignment: a
  // request either sees the fully initialized chain or the 503, never a
  // half-attached one.
  const authenticateRequest = authenticate(configs, allowAnonymous, authenticationRealm);
  jinagaHandler = (req, res, next) => {
    authenticateRequest(req, res, error => {
      if (error) {
        next(error);
        return;
      }
      checkForPolicyChanges?.();
      current.instance.handler(req, res, next);
    });
  };

  // Only open the readiness pool and mark the replicator ready once
  // initialization has fully succeeded. If any step above throws, the pool is
  // never created (so it can't leak) and /ready keeps reporting "initializing".
  initializeHealthCheck(pgConnection);
  setReady(true);
}

interface RunningReplicator {
  instance: JinagaServerInstance;
  // Stops the subscription observers attached to this instance's fact manager.
  stopSubscriptions: () => void;
}

// Re-read the policy directory and atomically swap in a freshly built instance.
// On a parse error the current rules are kept and the failure is logged, so a
// malformed edit never takes down a running replicator.
async function reloadPolicies(
  policiesPath: string,
  buildInstance: (ruleSet: RuleSet | undefined) => JinagaServerInstance,
  subscriptions: Awaited<ReturnType<typeof loadSubscriptions>>,
  getCurrent: () => RunningReplicator,
  setCurrent: (replicator: RunningReplicator) => void
): Promise<void> {
  let ruleSet: RuleSet | undefined;
  try {
    ruleSet = await loadPolicies(policiesPath);
  }
  catch (error) {
    Trace.warn(`Failed to reload security policies; keeping the currently loaded rules. ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const previous = getCurrent();
  const instance = buildInstance(ruleSet);

  // Subscriptions follow the active instance, so re-attach them to the new
  // fact manager before retiring the old one.
  const stopSubscriptions = runSubscriptions(subscriptions, instance.factManager);

  setCurrent({ instance, stopSubscriptions });
  Trace.info('Reloaded security policies.');

  // Retire the superseded instance after a grace period so in-flight requests
  // finish first. Its subscription observers are stopped and its database pools
  // closed, otherwise observers and connections would accumulate on each reload.
  setTimeout(() => {
    previous.stopSubscriptions();
    previous.instance.close().catch(error =>
      Trace.warn(`Error closing superseded replicator instance: ${error instanceof Error ? error.message : String(error)}`));
  }, RELOAD_GRACE_MS).unref();
}

// Start listening immediately so that /health and /ready are reachable for the
// entire startup window. Initialization then runs in the background; /jinaga is
// mounted and readiness flips to 200 only once it completes.
server.listen(app.get('port'), () => {
  printLogo();
  console.log(`  Replicator is running at http://localhost:${app.get('port')} in ${app.get('env')} mode`);
  console.log('  Press CTRL-C to stop\n');
});

initializeReplicator()
  .catch((error) => {
    printError();
    console.error("Error initializing replicator.", error);
    // Nothing retries initialization, so record the failure: /ready and /jinaga
    // both report "initialization failed" from here on, rather than claiming to
    // still be starting up.
    setInitializationFailed();
  });

function printLogo() {
  console.log(`
        *****************************            
     *** *******                     *****       
   **  ***                                ***    
 **    **                                    **  
 *     *                                      ** 
**     **               *******************    * 
**      **       ***********              ***  **
**      ***   **            *****           ** **
 **      ***  **                 *          ** * 
 **        ** **                **          **** 
  **        *****               **         ****  
   **        *****              *          ***   
    **         ***            **          ***    
     **          **         ****         **      
      **           **      ****         **       
       **           ***  **  *         **        
        **            ***   **        **         
          **               **        **          
          ***             **        **           
          ****           **        **            
           *****       ***        **             
             ***********        **               
              *** ***         **                 
                 ***       ***                   
                    *******                      
`);
}

function printError() {
  console.log(`
                   *********                     
                ***         ***                  
              **               **                
            ***                  **              
           ****                   **             
          ****                     **            
          ***          ****          *           
         **           ******          *          
        **            ******           *         
       **             ******           **        
      *               ******            **       
    **                *****              **      
   **                 *****               ***    
   *                   ****                ***   
  **                   ***                  ***  
 **                    **                    *** 
 *                                             * 
**                    ****                     **
**                   ******                    **
**                    *****                    * 
 **                                           ** 
  *                                         ***  
   **                                     ***    
      ***   ******                  *****        
          ********* **************               
`);
}
