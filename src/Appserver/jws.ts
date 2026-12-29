// import { createRemoteJWKSet, decodeProtectedHeader, JWK, jwtVerify } from 'jose';
// // import z from 'zod';

// // export const ATTESTATION_TYP = 'vnd.cloud.iosigno.identity-attestation+jwt';
// // export const API_CALL_TYP = 'vnd.cloud.iosigno.api-call+jwt';

// // const CA_ALG = 'ES256'; // Set to the authority's actual allowed signing algorithm.
// // const CLIENT_ALG = 'ES256';
// // const REQUEST_MAX_AGE = 30;

// // type Config = {
// //     issuer: string;   // Exact expected issuer identifier
// //     jwksUri: string;  // Trusted, configured JWKS URL
// //     audience: string; // Exact identifier for this API
// // };

// // const API_HEADER_SCHEMA = z.object({
// //     key_attestation: z.string(),
// // });

// // const API_PAYLOAD_SCHEMA = z.object({
// //     jti: z.string().min(1).max(128),
// //     resource: z.string().min(1),
// //     action: z.string().min(1),
// //     input: z.json(),
// // });

// // const ATTESTATION_PAYLOAD_SCHEMA = z.object({
// //     sub: z.string().min(1).max(512),
// //     attested_keys: z.array(z.json()).min(1).max(1),
// //     aud: z.never().optional(),
// //     exp: z.number().int().positive(),
// // });

// export function createApiVerifier(config: Config) {
//     // Capture trusted settings once; never resolve URLs from incoming JWTs.
//     // const { issuer, jwksUri, audience } = config;
//     // const jwksUrl = new URL(jwksUri);

//     // const authorityJWKS = createRemoteJWKSet(jwksUrl);

//     async function verifyApiCall(jws: string, resource: string) {
//         // Validating attestation
//         // const { key, sub } = await (async () => {
//         //     const header = API_HEADER_SCHEMA.parse(
//         //         decodeProtectedHeader(jws)
//         //     );

//         //     const { payload: unsafePayload } = await jwtVerify(
//         //         header.key_attestation,
//         //         authorityJWKS,
//         //         {
//         //             typ: ATTESTATION_TYP,
//         //             algorithms: [CA_ALG],
//         //             issuer,
//         //             requiredClaims: ['exp'],
//         //         },
//         //     );

//         //     const payload = ATTESTATION_PAYLOAD_SCHEMA.parse(unsafePayload);
//         //     return {
//         //         key: payload.attested_keys[0],
//         //         sub: payload.sub,
//         //     };
//         // })();

//         // // Validating request
//         // const { reply, request } = await (async () => {
//         //     const { payload: unsafePayload } = await jwtVerify(
//         //         jws,
//         //         key as JWK,
//         //         {
//         //             typ: API_CALL_TYP,
//         //             algorithms: [CLIENT_ALG],
//         //             audience,
//         //             requiredClaims: [],
//         //             maxTokenAge: REQUEST_MAX_AGE,
//         //         },
//         //     );

//         //     const payload = API_PAYLOAD_SCHEMA.parse(unsafePayload);
//         //     if (payload.resource !== resource)
//         //         throw new Error(`This api call is for a different api (received: ${payload.resource}, expected: ${resource})`);

//         //     return {
//         //         reply: {
//         //             exp: payload.exp,
//         //             nonce: payload.jti,
//         //         },
//         //         request: {
//         //             action: payload.action,
//         //             input: payload.input,
//         //         }
//         //     };
//         // })();

//         // Enforcing replay protection
//         if (!(await checkAndConsumeJti(reply)))
//             throw new Error('Replay detected');

//         // Returning request data
//         return {
//             sub: sub,
//             action: request.action,
//             input: request.input,
//         }
//     }

//     return {
//         verifyApiCall,
//     };
// }

// async function checkAndConsumeJti(data: { nonce: string, exp: number }): Promise<boolean> {
//     throw new Error('Replay protection not implemented');
// }