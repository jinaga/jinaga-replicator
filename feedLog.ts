import type { JinagaServer } from "jinaga-server";

type FeedLogConfig = Parameters<typeof JinagaServer.create>[0]["feedLog"];

// Reads JINAGA_FEED_LOG, which turns on jinaga-server's feed log: feeds that
// are read often are served from a log rather than from the feed query. It is
// off unless an operator sets it to "true", because it makes writes cost more
// and allows only one replicator per database.
//
// A value other than "true" or "false" is refused rather than read as off, so
// an operator who writes "yes" learns that the log is not running. Unset or
// empty means off, because a container that declares the variable without a
// value supplies an empty string.
//
// The log cannot run with JINAGA_POLICIES_WATCH. A policy reload runs the old
// and the new JinagaServer together until the old one's requests finish, and
// two servers that keep a feed log on one database refuse each other's saves.
export function readFeedLog(
  value: string | undefined = process.env.JINAGA_FEED_LOG,
  policiesWatch: string | undefined = process.env.JINAGA_POLICIES_WATCH
): FeedLogConfig {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "" || trimmed === "false") {
    return undefined;
  }
  if (trimmed !== "true") {
    throw new Error(`The environment variable JINAGA_FEED_LOG is set to ${JSON.stringify(value)}, which is neither "true" nor "false". The default is "false".`);
  }
  if (policiesWatch === "true") {
    throw new Error("JINAGA_FEED_LOG and JINAGA_POLICIES_WATCH are both \"true\". A policy reload runs two servers at once, and only one server per database can keep a feed log. Turn one of them off.");
  }
  return { enabled: true };
}
