/**
 * The device key's WebCrypto helpers live in @erp/browser-auth, shared with
 * the operator console so there is one implementation of the key, the JWS
 * signer and the thumbprint. Re-exported here so this app's imports stand.
 */
export * from '@erp/browser-auth/webcrypto';
