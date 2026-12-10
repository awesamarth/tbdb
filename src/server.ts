#!/usr/bin/env bun
import { app } from "./api";

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({ port, hostname, fetch: app.fetch });
console.log(`TBDB API listening on http://${server.hostname}:${server.port}`);
