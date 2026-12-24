/**
 * Prints the link the app would open for a campaign's web offer, on the LOCAL accounts test stack:
 * signs a seeded account in and calls `startWebHandoff` as the app does. The link works once, for
 * two minutes.
 *
 *   npm run emulators:accounts            (in one terminal, until it says ready)
 *   npm run emulators:accounts:link       (in another; optionally `-- <email> <campaign id>`)
 *
 * Runs only with FIREBASE_AUTH_EMULATOR_HOST and FUNCTIONS_EMULATOR_HOST naming this machine, which
 * the npm script sets, so it can never sign in to a real project.
 */
import { ACCOUNTS, CAMPAIGNS, PROJECT_ID, TEST_PASSWORD } from './accounts.mjs'

const LOCAL_HOST = /^(127\.0\.0\.1|localhost):\d+$/
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? ''
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST ?? ''
if (!LOCAL_HOST.test(authHost) || !LOCAL_HOST.test(functionsHost)) {
  console.error('Refusing: set FIREBASE_AUTH_EMULATOR_HOST and FUNCTIONS_EMULATOR_HOST to local emulators (npm run emulators:accounts:link does).')
  process.exit(1)
}

const [email = ACCOUNTS.listener.email, campaignId = CAMPAIGNS.offer] = process.argv.slice(2)

async function post(url, body, headers = {}) {
  let response
  try {
    response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  } catch {
    throw new Error(`No answer from ${new URL(url).host}. Is the stack running (npm run emulators:accounts)?`)
  }
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${response.status} ${reply.error?.message ?? ''} ${JSON.stringify(reply.error?.details ?? '')}`)
  return reply
}

try {
  const { idToken } = await post(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local`, {
    email,
    password: TEST_PASSWORD,
    returnSecureToken: true,
  })
  const { result } = await post(
    `http://${functionsHost}/${PROJECT_ID}/europe-west2/startWebHandoff`,
    { data: { campaignId } },
    { authorization: `Bearer ${idToken}` },
  )
  console.log(`${email}, campaign ${campaignId}, good once within ${result.expiresInSeconds} seconds:`)
  console.log(result.url)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
