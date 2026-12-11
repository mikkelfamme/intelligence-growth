import { loginFailure, logout } from '../../../src/server/auth'
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export function POST(request: Request) { return logout(request).catch(loginFailure) }
