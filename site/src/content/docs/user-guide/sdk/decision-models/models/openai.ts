import { OpenAIDecisionModel } from '@strands-agents/sdk/decisions/openai'

export async function configurationExample() {
  // --8<-- [start:configuration]
  // Reads OPENAI_API_KEY; defaults to gpt-6-luna
  const decisions = new OpenAIDecisionModel()

  const result = await decisions.ask('I was charged twice for order 1182.', {
    urgent: { question: 'Is this urgent?', choices: 'boolean' },
    department: {
      question: 'Which team should handle this?',
      choices: ['billing', 'shipping', 'technical'],
      uncertainty: { minConfidence: 0.6 },
    },
  })
  console.log(result.answers, result.metadata.confidence)
  // --8<-- [end:configuration]
}

export async function timeoutExample() {
  // --8<-- [start:timeout]
  const decisions = new OpenAIDecisionModel({
    // Time out each attempt after five seconds, and retry at most once
    clientConfig: { timeout: 5000, maxRetries: 1 },
  })
  const { answers } = await decisions.ask('My package never arrived.', {
    department: {
      question: 'Which team should handle this?',
      choices: ['billing', 'shipping', 'technical'],
    },
  })
  console.log(answers.department)
  // --8<-- [end:timeout]
}
