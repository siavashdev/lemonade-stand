// Errors raised when a streamed model response is cut short on purpose.

/** The stream was aborted because the model fell into a loop. */
export class RepetitionError extends Error {
  readonly source: 'content' | 'reasoning'

  constructor(
    source: 'content' | 'reasoning',
    message = 'The model started repeating itself and was stopped.'
  ) {
    super(message)
    this.name = 'RepetitionError'
    this.source = source
  }
}

/** The stream was aborted because the model stopped producing output. */
export class StallError extends Error {
  readonly kind: 'first-token' | 'idle'
  readonly seconds: number

  constructor(kind: 'first-token' | 'idle', seconds: number) {
    super(
      kind === 'first-token'
        ? `The model did not start answering within ${seconds} seconds and the request was stopped.`
        : `The model produced no output for ${seconds} seconds and the request was stopped.`
    )
    this.name = 'StallError'
    this.kind = kind
    this.seconds = seconds
  }
}
