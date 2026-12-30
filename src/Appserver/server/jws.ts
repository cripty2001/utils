
import { calculateJwkThumbprint, compactVerify, EmbeddedJWK } from "jose";
import Type from "typebox";
import { Compile } from "typebox/schema";
import { enforceSchema, timeadd } from "../../index.js";

import { AppserverHandledError, AppserverValidationHandledError } from "./errors.js";

const HeaderSchema = Type.Object({
    alg: Type.Literal("ES256"),
    typ: Type.Literal("vnd.org-adigitalmaker.rpc+jws"),
    cty: Type.Literal("application/json"),

    crit: Type.Optional(
        Type.Array(Type.String())
    ),
    b64: Type.Optional(
        Type.Literal(true)
    ),
    jwk: Type.Optional(
        Type.Any()
    ),

    iat: Type.Optional(
        Type.Integer({
            minimum: 0
        })
    ),
    nbf: Type.Integer({
        minimum: 0
    }),
    exp: Type.Integer({
        minimum: 0
    }),
    url: Type.String({
        format: "url"
    }),
    nonce: Type.String({
        format: "uuid"
    })
}, {
    additionalProperties: false
});
const HeaderValidator = Compile(HeaderSchema);
export async function authenticateJws(
    jws: string,
    expected: {
        urlPrefix: string | URL
        maxSignatureAge: number,
    },
    cbs: {
        enforceNonce: (nonce: string, expiration: Date) => Promise<void>;
    }
): Promise<{ payload: any, kid: string, url: string }> {
    // Verifying signature with embedded jwk
    const { key, payload, protectedHeader: unsafeHeader } = await compactVerify(
        jws,
        EmbeddedJWK,
        {
            algorithms: ["ES256"],
            crit: {
                nbf: true,
                exp: true,
                url: true,
                nonce: true,
                iat: true,
            }
        }
    );

    // Enforcing schema
    const header = enforceSchema(
        HeaderSchema,
        unsafeHeader,
        {
            validator: HeaderValidator,
            buildError: AppserverValidationHandledError.from
        }
    );

    // Checking dates
    const now = Math.floor(Date.now() / 1000);
    const { iat, nbf, exp } = header;

    if (iat && iat > now)
        throw new Error("Signature issued in the future");

    if (exp < now)
        throw new Error("Signature expired");
    if (nbf > now)
        throw new Error("Signature not yet valid");

    if (exp - nbf > expected.maxSignatureAge)
        throw new Error("Signature validity period too long");

    // Matching expected url
    const expectedUrl = expected.urlPrefix.toString();
    const receivedUrl = header.url;
    if (!receivedUrl.startsWith(expectedUrl.toString()))
        throw new AppserverHandledError("INVALID_URL", "You are attempting contacting the wrong server", 404, {
            expected: expectedUrl, received: receivedUrl
        });

    // Enforcing nonce
    await cbs.enforceNonce(header.nonce, timeadd({ seconds: expected.maxSignatureAge * 2 }))
        .catch(() => {
            throw new Error("Nonce Replay Detected");
        });

    // Returning parsed data
    return {
        url: receivedUrl,
        kid: await calculateJwkThumbprint(key),
        payload,
    };
}