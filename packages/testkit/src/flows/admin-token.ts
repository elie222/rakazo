/**
 * The fixture admin token reaches the bot's computer only through the private command environment,
 * moves into an unexported shell variable and is unset before anything starts. Fixture servers read
 * it on stdin and admin requests pass it through a curl header file, so no process argv holds it.
 */
export function flowAdminToken(envName: string) {
  return {
    takeToken: `token="$${envName}"; unset ${envName}`,
    privateEnv: (adminToken: string) => ({ [envName]: adminToken }),
    curl: (args: string) => `printf 'x-admin-token: %s\\n' "$token" | curl -fsS -H @- ${args}`,
  };
}
