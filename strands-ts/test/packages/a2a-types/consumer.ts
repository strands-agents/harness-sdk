// A project that type-checks its libraries (skipLibCheck false) against the built A2A declarations.
// It runs on whichever @a2a-js/sdk major is installed, so it catches a declaration that names a
// type only one major exports.
import { A2AAgent, A2AServer, type A2AEventData } from '@strands-agents/sdk/a2a'
import { A2AExpressServer } from '@strands-agents/sdk/a2a/express'
import { makeA2AClient } from '@strands-agents/sdk/vended-tools/a2a-client'

type IsAny<T> = 0 extends 1 & T ? true : false

// Fails to compile when A2AEventData degrades to `any`.
export const eventIsPrecise: IsAny<A2AEventData> = false

export const entryPoints = [A2AAgent, A2AServer, A2AExpressServer, makeA2AClient]
