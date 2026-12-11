import { loginFailure, startLogin } from '../../../src/server/auth'
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export function GET(request: Request) { return startLogin(request).catch(loginFailure) }
