import { Agent, Model } from '@strands-agents/sdk'
import { A2AExpressServer } from '@strands-agents/sdk/a2a/express'

// A model that always answers pong: the check is about bundling and loading A2A, not about a model.
class PongModel extends Model {
  getConfig() {
    return { modelId: 'pong' }
  }
  updateConfig() {}
  async *stream() {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'pong' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}

const agentFactory = () => new Agent({ model: new PongModel(), printer: false })
const server = new A2AExpressServer({ agentFactory, name: 'Bundle Check', port: Number(process.env.A2A_BUNDLE_PORT) })
await server.serve()
console.log('listening')
