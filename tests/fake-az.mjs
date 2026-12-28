// A stand-in for the Azure CLI in tests (any OS). It answers `az account get-access-token` with the token in the
// file FAKE_AZ_TOKEN, or fails as az does before `az login` when that file is empty. FAKE_AZ_LOG gets each call.
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_AZ_LOG, args.join(' ') + '\n')
if (args[0] === '--version') process.exit(0)
const token = fs.readFileSync(process.env.FAKE_AZ_TOKEN, 'utf8').trim()
if (`${args[0]} ${args[1]}` !== 'account get-access-token' || !token) {
  process.stderr.write("ERROR: Please run 'az login' to setup account.\n")
  process.exit(1)
}
process.stdout.write(JSON.stringify({ accessToken: token, expires_on: Math.floor(Date.now() / 1000) + 3600, tokenType: 'Bearer' }))
