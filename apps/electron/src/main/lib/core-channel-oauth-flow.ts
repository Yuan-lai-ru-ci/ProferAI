/** Browser runs locally, but the callback can commit only to its original authorized connection. */
export async function bindCoreChannelOAuth<C, R>(input: {
  assertCurrent(): void
  validateChannel(): Promise<void>
  login(): Promise<C>
  write(credentials: C): Promise<R>
}): Promise<R> {
  input.assertCurrent()
  await input.validateChannel()
  input.assertCurrent()
  const credentials = await input.login()
  input.assertCurrent()
  const saved = await input.write(credentials)
  input.assertCurrent()
  return saved
}
