import { verifyRoleToken } from "./verify-role-token.js"

export const verifyCustomerToken = verifyRoleToken("customer")
