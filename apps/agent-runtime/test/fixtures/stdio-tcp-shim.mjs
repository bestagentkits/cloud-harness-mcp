#!/usr/bin/env node
/* global process */
// Test-only stand-in for the MCP tool server process: it announces the tool socket the driver
// passed in its environment, then pipes its standard input and output to a loopback TCP port where
// the test runs the real tool server code in process.
import { connect } from 'node:net';

const socket = connect(Number(process.argv[2]), '127.0.0.1', () => {
  socket.write(`${JSON.stringify({ toolSocket: process.env.CLOUD_HARNESS_TOOL_SOCKET })}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on('close', () => process.exit(0));
