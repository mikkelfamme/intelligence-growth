import { loginFailure, openBrowserWorkspace, redeemBrowserWorkspace } from '../../../src/server/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request: Request) {
  try {
    return openBrowserWorkspace(request)
  } catch (error) {
    return loginFailure(error)
  }
}

export function POST(request: Request) {
  return redeemBrowserWorkspace(request).catch(loginFailure)
}
