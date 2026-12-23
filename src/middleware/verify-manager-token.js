import { verifyRoleToken } from "./verify-role-token.js"

export const verifyManagerToken = verifyRoleToken("manager")
