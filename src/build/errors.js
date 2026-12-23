export class BuildError extends Error {
  /**
   * @param {string} message
   * @param {{ stage?: string, path?: string|null, target?: string|null, hint?: string|null, cause?: unknown }} [options]
   */
  constructor(message, { stage = 'build', path = null, target = null, hint = null, cause = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'BuildError';
    this.stage = stage;
    this.path = path;
    this.target = target;
    this.hint = hint;
  }
}
