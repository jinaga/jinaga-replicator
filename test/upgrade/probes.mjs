// Feature probes, run against one replicator over HTTP.
//
//   node probes.mjs <group> <base url> <new|old>
//
// With "new", each check must pass. With "old" (a 3.8.1 replicator, for
// comparison) the outcome is printed and nothing fails, so one run of the
// harness shows what changed.
import { createHash } from "node:crypto";
import { check as strictCheck, done, read, records, request, save, token, readFeeds } from "./lib.mjs";

const [group, base, mode = "new"] = process.argv.slice(2);
const check = mode === "new"
  ? strictCheck
  : (name, ok, detail = "") => console.log(`INFO  ${name}: ${ok ? "as 4.0 expects" : "differs from 4.0"}${detail ? `  (${detail})` : ""}`);
const short = r => `${r.status} ${(r.text || "").replace(/\s+/g, " ").slice(0, 140)}`;
const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const groups = {
  // F1, F2, F3, F17, F18: specification shapes, on an open replicator.
  async shapes() {
    const disconnected = await read(base, `
let a: H.Company = { name: "a" }
let b: H.Person = { name: "b" }
(a: H.Company, b: H.Person) {
    o: H.Office [ o->company: H.Company = a ]
    p: H.Project [ p->creator: H.Person = b ]
} => { o = o p = p }`);
    check("F1 a disconnected /read is refused with 400 naming both subgraphs",
      disconnected.status === 400 && /disconnected/i.test(disconnected.text), short(disconnected));

    const joined = await read(base, `
let a: H.Company = { name: "a" }
(a: H.Company) {
    o: H.Office [ o->company: H.Company = a ]
} => o`);
    check("F1 control: the same spec joined is served", joined.status === 200, short(joined));

    const unusedGiven = await read(base, `
let a: H.Company = { name: "a" }
let b: H.Person = { name: "b" }
(a: H.Company, b: H.Person) {
    o: H.Office [ o->company: H.Company = a ]
} => o`);
    check("F2 a given that no match uses is served", unusedGiven.status === 200, short(unusedGiven));

    const products = {
      "J!": `
let p1: H.R = { n: 1 }
let p2: H.A = { n: 2 }
(p1: H.R, p2: H.A) {
    u: H.A [ u->a: H.A = p2 ]
    c: H.A [ c->r: H.R = p1 !E { e: H.E [ e->c: H.A = c ] } ]
    x: H.B [ x->c: H.A = c x->u: H.A = u ]
} => x`,
      "B": `
let p1: H.R = { n: 1 }
let p2: H.A = { n: 2 }
(p1: H.R, p2: H.A) {
    u: H.U [ u->r: H.R = p1 ]
    x: H.X [ x->a: H.A = p2 !E { e: H.E [ e->u: H.U = u e->x: H.X = x ] } ]
} => x`
    };
    for (const [shape, text] of Object.entries(products)) {
      const r = await request(`${base}/feeds`, { contentType: "text/plain", body: text });
      check(`F3 a ${shape} product feed is refused with 400`, r.status === 400, short(r));
    }

    // F17: a specification with no matches returns its given.
    const company = { type: "H.Company", name: `given-only-${run}` };
    await save(base, records(company));
    const givenOnly = await read(base, `
let c: H.Company = { name: "given-only-${run}" }
(c: H.Company) { } => c.name`);
    check("F17 a given-only /read returns the given",
      givenOnly.status === 200 && givenOnly.text.includes(`given-only-${run}`), short(givenOnly));

    // F18: an identity between two bound labels, `o = office`. Before
    // jinaga-server #230 the office of another company was returned too.
    const mine = { type: "H.Company", name: `mine-${run}` };
    const theirs = { type: "H.Company", name: `theirs-${run}` };
    await save(base, [
      ...records({ type: "H.Office", company: mine, name: `own-${run}` }),
      ...records({ type: "H.Office", company: theirs, name: `other-${run}` })
    ]);
    const officeOf = (owner, name) => read(base, `
let owner: H.Company = { name: "${owner}-${run}" }
let office: H.Office = { company: owner, name: "${name}-${run}" }
let company: H.Company = { name: "mine-${run}" }
(office: H.Office, company: H.Company [
    E { o: H.Office [ o->company: H.Company = company o = office ] }
]) { } => office.name`);
    const other = await officeOf("theirs", "other");
    check("F18 an identity condition returns no office of another company",
      other.status === 200 && Array.isArray(other.json) && other.json.length === 0, short(other));
    const own = await officeOf("mine", "own");
    check("F18 control: it returns the office of the given company",
      own.status === 200 && own.text.includes(`own-${run}`), short(own));
  },

  // F13: the graph save line limit, at the default of 1 MiB.
  async lineLimit() {
    const limit = Number(process.env.EXPECT_LIMIT || 1024 * 1024);
    const fact = bytes => ({ type: "H.Blob", run, body: "x".repeat(bytes) });
    const under = await save(base, records(fact(limit - 4096)), { format: "graph" });
    check(`F13 a fact just under ${limit} bytes is saved`, under.status === 201, short(under));
    const over = await save(base, records(fact(limit + 1)), { format: "graph" });
    check(`F13 a fact over ${limit} bytes is refused with 413`,
      over.status === 413 && /exceeded the maximum/.test(over.text), short(over));
  },

  // F5: a fact authorized by another fact in the same request.
  async batch() {
    const login = async sub => {
      const auth = token(sub);
      const r = await request(`${base}/login`, { method: "GET", auth });
      if (r.status !== 200) throw new Error(`login ${sub}: ${short(r)}`);
      return { auth, user: { type: "Jinaga.User", publicKey: r.json.userFact.fields.publicKey } };
    };
    const organizer = await login(`organizer-${run}`);
    const attendee = await login(`attendee-${run}`);
    const tenant = { type: "H.Tenant", creator: organizer.user, identifier: run };
    const t = await save(base, records(tenant), { auth: organizer.auth });
    if (t.status !== 201) throw new Error(`tenant: ${short(t)}`);

    const attendance = { type: "H.Attendee", user: attendee.user, tenant };
    const answer = { type: "H.Answer", tenant, author: attendee.user, value: "yes" };
    const both = await save(base, [...records(attendance), ...records(answer)].filter(unique), { auth: attendee.auth });
    check("F5 an Answer and the Attendee that authorizes it are accepted in one request", both.status === 201, short(both));

    const tenant2 = { type: "H.Tenant", creator: organizer.user, identifier: `${run}-2` };
    await save(base, records(tenant2), { auth: organizer.auth });
    const alone = await save(base, records({ type: "H.Answer", tenant: tenant2, author: attendee.user, value: "no" }), { auth: attendee.auth });
    check("F5 control: an Answer nothing authorizes is refused with 403", alone.status === 403, short(alone));
  },

  // F6, F7: share rules that 3.8.1 could not build.
  async feeds() {
    const calendar = { type: "H.Calendar", name: `cal-${run}` };
    const kept = { type: "H.Event", calendar, name: "kept" };
    const pendingDelete = { type: "H.Event", calendar, name: "delete pending" };
    const approvedDelete = { type: "H.Event", calendar, name: "delete approved" };
    const d1 = { type: "H.Delete", event: pendingDelete };
    const d2 = { type: "H.Delete", event: approvedDelete };
    const approval = { type: "H.Approval", delete: d2 };
    await save(base, [kept, pendingDelete, d1, approval].flatMap(records).filter(unique));
    const spec = `
let c: H.Calendar = { name: "cal-${run}" }
(c: H.Calendar) {
    e: H.Event [
        e->calendar: H.Calendar = c
        !E { d: H.Delete [ d->event: H.Event = e E { a: H.Approval [ a->delete: H.Delete = d ] } ] }
    ]
} => e`;
    const events = await read(base, spec);
    const names = Array.isArray(events.json) ? events.json.map(e => e.name).sort() : [];
    check("F6 events whose delete is approved drop out; the rest are shared",
      events.status === 200 && JSON.stringify(names) === JSON.stringify(["delete pending", "kept"]), `${events.status} ${JSON.stringify(names)}`);
    const feeds = await readFeeds(base, spec);
    check("F6 the feed of that share rule is served", feeds.status === 200, feeds.text || "");

    const restaurant = { type: "H.Restaurant", name: `r-${run}` };
    const server = { type: "H.Server", restaurant, name: "sam" };
    const rate = { type: "H.Rate", server, value: 20 };
    await save(base, records(rate));
    const rates = await read(base, `
let r: H.Restaurant = { name: "r-${run}" }
(r: H.Restaurant) {
    s: H.Server [
        s->restaurant: H.Restaurant = r
        !E { st: H.Terminated [ st->server: H.Server = s !E { sr: H.Rehired [ sr->terminated: H.Terminated = st ] } ] }
    ]
} => { rates = { sr: H.Rate [ sr->server: H.Server = s ] } => sr.value }`);
    check("F7 a share rule that repeats a label serves its rates",
      rates.status === 200 && rates.text.includes("20"), short(rates));
  },

  // F19: an existential condition that joins only a given (jinaga.js #434).
  // The `given-only` fixture holds a share rule and a subscription of this
  // shape, so the replicator being ready at all shows that both parsed.
  async givenOnly() {
    const root = { type: "H.Root", name: `given-only-${run}` };
    await save(base, records({ type: "H.Item", root, name: "item" }));
    // A lock on another root must not hold for this one.
    await save(base, records({ type: "H.Lock", root: { type: "H.Root", name: `other-${run}` } }));
    const spec = `
let r: H.Root = { name: "given-only-${run}" }
(r: H.Root) {
    b: H.Item [
        b->root: H.Root = r
        !E { a: H.Lock [ a->root: H.Root = r ] }
    ]
} => b.name`;
    const before = await read(base, spec);
    check("F19 a condition on the given alone returns the item while no lock exists",
      before.status === 200 && JSON.stringify(before.json) === JSON.stringify(["item"]), short(before));
    const feedsBefore = await readFeeds(base, spec);
    check("F19 the feeds of that share rule are served", feedsBefore.status === 200, feedsBefore.text || "");

    await save(base, records({ type: "H.Lock", root }));
    const after = await read(base, spec);
    check("F19 it returns nothing once a lock on the given exists",
      after.status === 200 && Array.isArray(after.json) && after.json.length === 0, short(after));
  },

  // #82 and #83: the content routes, behind the replicator's body parsers. A
  // PUT of an object whose fact is saved is stored and answers 201; an old
  // image answers 404 from Express, which is what the INFO lines show.
  async content() {
    const auth = token(`content-${run}`);
    // A signed-in user must call /login once before saving.
    const signedIn = await request(`${base}/login`, { method: "GET", auth });
    if (signedIn.status !== 200) throw new Error(`login: ${short(signedIn)}`);
    const folder = { type: "H.Folder", name: `content-${run}` };
    const hashOf = bytes => createHash("sha512").update(bytes).digest("base64");
    // Saves the fact that names `bytes`, then uploads `sent` (default: the same bytes).
    async function put(type, name, bytes, contentType, { prefix = "", sent = bytes } = {}) {
      const recs = records({ type, folder, h: hashOf(bytes), name });
      const saved = await save(base, recs, { auth });
      const ref = recs[recs.length - 1];
      const url = `${base}${prefix}/content/${encodeURIComponent(ref.type)}/${encodeURIComponent(ref.hash)}`;
      return { saved, response: await request(url, { method: "PUT", body: sent, contentType, auth }) };
    }

    const text = await put("H.Doc", "one", Buffer.from("hello"), "text/plain");
    check("C1 a PUT of matching text/plain bytes for a saved H.Doc answers 201",
      text.response.status === 201, short(text.response));

    const doubled = await put("H.Doc", "two", Buffer.from("hello again"), "text/plain", { prefix: "/" });
    check("C1 a PUT behind a doubled slash answers 201 too",
      doubled.response.status === 201, short(doubled.response));

    const json = await put("H.Json", "three", Buffer.from('{"a":1}'), "application/json");
    check("C2 an application/json upload reaches the route with its bytes intact",
      json.response.status === 201, short(json.response));

    const mismatch = await put("H.Doc", "four", Buffer.from("hello"), "text/plain", { sent: Buffer.from("not hello") });
    check("C2 control: bytes that do not match the fact's hash are refused, not stored",
      mismatch.response.status >= 400 && mismatch.response.status !== 404, short(mismatch.response));

    check("C3 saving and reading still go through the body parsers",
      text.saved.status < 300, short(text.saved));
  },

  // #82 criterion 2: with JINAGA_CONTENT unset the routes are not mounted.
  async contentOff() {
    const auth = token(`content-${run}`);
    // A signed-in user must call /login once before saving.
    const signedIn = await request(`${base}/login`, { method: "GET", auth });
    if (signedIn.status !== 200) throw new Error(`login: ${short(signedIn)}`);
    const bytes = Buffer.from("hello");
    const recs = records({ type: "H.Doc", folder: { type: "H.Folder", name: `off-${run}` }, h: createHash("sha512").update(bytes).digest("base64"), name: "off" });
    await save(base, recs, { auth });
    const ref = recs[recs.length - 1];
    const response = await request(`${base}/content/${encodeURIComponent(ref.type)}/${encodeURIComponent(ref.hash)}`,
      { method: "PUT", body: bytes, contentType: "text/plain", auth });
    check("C4 with JINAGA_CONTENT unset the same PUT answers 404", response.status === 404, short(response));
  },

  // #82 criterion 4: a policy reload changes what the next PUT is held to. Run
  // twice by run.sh, with the declared limit edited between the runs.
  async contentLimit() {
    const auth = token(`content-${run}`);
    // A signed-in user must call /login once before saving.
    const signedIn = await request(`${base}/login`, { method: "GET", auth });
    if (signedIn.status !== 200) throw new Error(`login: ${short(signedIn)}`);
    const bytes = Buffer.from("twenty bytes long!!!");
    const recs = records({ type: "H.Doc", folder: { type: "H.Folder", name: `limit-${run}` }, h: createHash("sha512").update(bytes).digest("base64"), name: "limit" });
    await save(base, recs, { auth });
    const ref = recs[recs.length - 1];
    const url = `${base}/content/${encodeURIComponent(ref.type)}/${encodeURIComponent(ref.hash)}`;
    const expectStored = process.env.EXPECT_STORED === "true";
    let response;
    // A reload runs in the background after the first request that sees the
    // changed file, so give it a few seconds to take effect.
    for (let i = 0; i < 20; i++) {
      response = await request(url, { method: "PUT", body: bytes, contentType: "text/plain", auth });
      if (expectStored ? response.status === 201 : (response.status >= 400 && !/fact_missing/.test(response.text))) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    check(expectStored
      ? "C5 after the policy raises maxBytes, the 20-byte object is stored"
      : "C5 under maxBytes 16, a 20-byte object is refused (and not as a missing fact)",
      expectStored ? response.status === 201 : (response.status >= 400 && !/fact_missing/.test(response.text)),
      short(response));
  },

  // #85: a replicator without allow-anonymous. The fixture has no security
  // policies, so a request that gets past authentication is served with a 200.
  async closed() {
    const text = `let c: H.Company = { name: "closed-${run}" }\n(c: H.Company) { } => c.name`;
    const readWith = authorization => request(`${base}/read`, { contentType: "text/plain", body: text, authorization });

    const none = await readWith(undefined);
    check("A1 control: with no Authorization header, a read is answered 401 No token",
      none.status === 401 && none.text === "No token", short(none));
    for (const [authorization, reason] of [
      ["Basic dXNlcjpwYXNz", "No token"],
      ["Token abc", "No token"],
      ["Bearerabc", "No token"],
      ["", "No token"],
      ["Bearer", "The access token is malformed"]
    ]) {
      const r = await readWith(authorization);
      check(`A2 "${authorization}" is answered 401 ${reason}`, r.status === 401 && r.text === reason, short(r));
    }

    const sub = `closed-${run}`;
    const valid = token(sub);
    const canonical = await request(`${base}/login`, { method: "GET", authorization: `Bearer ${valid}` });
    check("A3 control: Bearer <token> logs in", canonical.status === 200 && !!canonical.json?.userFact, short(canonical));
    for (const scheme of ["bearer ", "BEARER ", "Bearer  "]) {
      const r = await request(`${base}/login`, { method: "GET", authorization: `${scheme}${valid}` });
      check(`A3 "${scheme}<token>" logs in as the same user`, r.status === 200 && !!r.json?.userFact
        && JSON.stringify(r.json.userFact) === JSON.stringify(canonical.json?.userFact), short(r));
    }

    const forged = await readWith(`bearer ${valid.slice(0, valid.lastIndexOf("."))}.AAAA`);
    check("A4 a lowercase scheme does not skip the signature check",
      forged.status === 401 && forged.text === "The access token's signature does not verify", short(forged));

    const preflight = await request(`${base}/read`, { method: "OPTIONS" });
    check("A5 OPTIONS needs no authentication", preflight.status < 300, short(preflight));
  },

  // #87: every 401 carries a challenge, and a bad token's names what is wrong
  // with it. Run by run.sh with the default realm, and with EXPECT_REALM.
  async challenges() {
    const realm = `Bearer realm="${process.env.EXPECT_REALM || "jinaga"}"`;
    const now = Math.floor(Date.now() / 1000);
    const login = authorization => request(`${base}/login`, { method: "GET", authorization });
    const challenge = r => r.headers.get("www-authenticate");
    const detail = r => `${short(r)}; ${challenge(r)}`;

    for (const [name, authorization] of [["no header", undefined], ["another scheme", "Basic dXNlcjpwYXNz"]]) {
      const r = await login(authorization);
      check(`A7 ${name} is challenged with the realm and no error`,
        r.status === 401 && r.text === "No token" && challenge(r) === realm, detail(r));
    }

    const sub = `challenges-${run}`;
    const bad = (claims, header) => token(sub, sub, { claims, header });
    const valid = token(sub);
    const forge = t => `${t.slice(0, t.lastIndexOf("."))}.AAAA`;
    for (const [name, credential, description] of [
      ["a bare Bearer", "", "The access token is malformed"],
      ["an undecodable token", "x.y.z", "The access token is malformed"],
      ["a token with no sub", bad({ sub: undefined }), "The access token names no subject"],
      ["an unknown iss", bad({ iss: "stranger" }), "The access token's issuer is not trusted"],
      ["an unknown aud", bad({ aud: "elsewhere" }), "The access token's audience is not this replicator"],
      ["an unknown kid", bad({}, { kid: "stranger" }), "The access token's signing key is unknown"],
      ["no kid", bad({}, { kid: undefined }), "The access token's signing key is unknown"],
      ["an expired token", bad({ exp: now - 60 }), "The access token has expired"],
      ["a token with nbf ahead", bad({ nbf: now + 600 }), "The access token is not yet valid"],
      ["a bad signature", forge(valid), "The access token's signature does not verify"],
      ["a bad signature on an expired token", forge(bad({ exp: now - 60 })), "The access token's signature does not verify"]
    ]) {
      const r = await login(`Bearer ${credential}`);
      check(`A8 ${name} is answered "${description}"`,
        r.status === 401 && r.text === description
        && challenge(r) === `${realm}, error="invalid_token", error_description="${description}"`, detail(r));
    }

    const outage = await login(`Bearer ${bad({ iss: "unreachable" })}`);
    check("A9 an unreachable signing-key endpoint is 503 with Retry-After and no challenge",
      outage.status === 503 && outage.headers.get("retry-after") === "5" && challenge(outage) === null, detail(outage));

    const accepted = await login(`Bearer ${valid}`);
    check("A10 control: a valid token is accepted", accepted.status === 200 && challenge(accepted) === null, detail(accepted));
  },

  // #85: with allow-anonymous, no header is anonymous, and a header that is not
  // a bearer credential is still refused.
  async anonymous() {
    const text = `let c: H.Company = { name: "anonymous-${run}" }\n(c: H.Company) { } => c.name`;
    const readWith = authorization => request(`${base}/read`, { contentType: "text/plain", body: text, authorization });
    const none = await readWith(undefined);
    check("A6 control: with no Authorization header, a read is served", none.status === 200, short(none));
    for (const authorization of ["Basic dXNlcjpwYXNz", "Token abc", "", "Bearer"]) {
      const r = await readWith(authorization);
      check(`A6 "${authorization}" is answered 401`, r.status === 401, short(r));
    }
  },

  // S1, S2: registering a feed, and the blank line an idle stream sends every
  // 30 seconds. The wait below is what is being measured, so it is real time.
  async feedStream() {
    const text = `let c: H.Company = { name: "stream-${run}" }
(c: H.Company) {
    o: H.Office [ o->company: H.Company = c ]
} => o`;
    const register = body => request(`${base}/feeds`, { contentType: "text/plain", body });
    const plain = await register(`${text}\n\n`);
    check("S1 control: a registration with trailing blank lines is served", plain.status === 200, short(plain));
    const twice = await register(`${text}\n${text}`);
    check("S1 text after the specification is refused with 400", twice.status === 400, short(twice));

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 40000);
    const started = Date.now();
    let received = "", blankAfter;
    try {
      const stream = await fetch(`${base}/feeds/${plain.json.feeds[0]}`,
        { headers: { Accept: "application/x-jinaga-feed-stream" }, signal: abort.signal });
      for await (const chunk of stream.body) {
        received += Buffer.from(chunk).toString();
        // Every page ends in exactly two newlines, so a third in a row is the
        // blank line of an idle stream, however the bytes are split into chunks.
        if (received.includes("\n\n\n")) {
          blankAfter = Date.now() - started;
          break;
        }
      }
    }
    catch (error) {
      if (!abort.signal.aborted) throw error;
    }
    finally {
      clearTimeout(timer);
      abort.abort();
    }
    check("S2 an idle feed stream sends a blank line after about 30 seconds",
      blankAfter > 25000 && blankAfter < 36000, blankAfter ? `${blankAfter} ms` : `none in 40 s; received ${JSON.stringify(received.slice(0, 80))}`);
  }
};

function unique(r, i, all) {
  return all.findIndex(o => o.type === r.type && o.hash === r.hash) === i;
}

try {
  await groups[group]();
}
catch (error) {
  strictCheck(`${group} ran`, false, error.message);
}
done();
