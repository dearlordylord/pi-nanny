export function directCodex(executable: string, argv: readonly string[]) {
  return (
    /(?:^|\/)codex$/u.test(executable) &&
    argv.includes("--no-daemon") &&
    !argv.includes("app-server") &&
    !argv.some((argument) => argument === "--remote" || argument.startsWith("--remote="))
  )
}
export function resumedSession(argv: readonly string[]) {
  const index = argv.indexOf("resume")
  return index < 0 ? undefined : argv.slice(index + 1).find((argument) => /^[a-f0-9-]{36}$/u.test(argument))
}
