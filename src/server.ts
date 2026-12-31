#!/usr/bin/env node
/** Local server: talks to one MCP client over stdio and keeps its data in files. */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { connect } from "./connect.ts";
import { createServer } from "./tools.ts";

if (process.argv[2] === "login") {
  const { url, done } = await connect(true);
  console.log(`Open this in your browser:\n${url}`);
  await done;
} else {
  serveStdio(() => createServer(connect));
}
