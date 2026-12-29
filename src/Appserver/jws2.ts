
import { compactVerify, decodeProtectedHeader, JWK } from "jose";
import Type, { Static, TObject, TProperties } from "typebox";
import { Compile, Validator } from "typebox/schema";
import { timeadd } from "../index.js";

const MAX_SIGNATURE_AGE_S = 30;

const HeaderSchema = Type.Object({
    alg: Type.Literal("ES256"),
    typ: Type.Literal("vnd.org-adigitalmaker.rpc+jws"),
    cty: Type.Literal("application/json"),

    crit: Type.Optional(Type.Array(Type.String())),
    b64: Type.Optional(Type.Literal(true)),

    kid: Type.String(),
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

type Key = {
    id: string;
    uid: string;
    jwk: JWK;
    nbf: Date;
    exp: Date;
    permissions: string[] | null;
};
type User = {
    id: string;
    permissions: string[];
};

async function getKey(
    kid: string
): Promise<Key | null> {
    throw new Error("TODO: implement getUserKey");
}

async function getUser(id: string): Promise<User | null> {
    throw new Error("TODO: implement getUser");
}

function enforceNonce(nonce: string, expiration: Date): Promise<void> {
    throw new Error("Function not implemented.");
}

function enforceSchema<T extends TProperties>(validator: Validator<TObject<T>>, value: unknown): Static<TObject<T>> {
    if (!validator.Check(value)) {
        const errors = [...validator.Errors(value)];
        console.error(errors);
        throw new Error("Invalid schema");
    }
    return value;
}

export async function authenticate(
    jws: string
): Promise<{
    uid: string;
    permissions: string[];
    url: string;
    payload: Uint8Array;
}> {
    const { kid, url, nonce } = (() => {
        const parsed = enforceSchema(
            HeaderValidator,
            decodeProtectedHeader(jws)
        );

        const now = Math.floor(Date.now() / 1000);
        if (parsed.exp < now)
            throw new Error("Signature expired");
        if (parsed.exp > now + MAX_SIGNATURE_AGE_S)
            throw new Error("Expiration too far in the future");

        return {
            kid: parsed.kid,
            url: parsed.url,
            nonce: parsed.nonce
        };
    })();

    const { uid, permissions, jwk } = await (async () => {
        const key = await getKey(kid);
        if (!key)
            throw new Error("Key not found");

        if (key.nbf > new Date())
            throw new Error("Key not yet valid");
        if (key.exp < new Date())
            throw new Error("Key expired");

        const user = await getUser(key.uid);
        if (!user)
            throw new Error("User not found");

        const keyPermissions = new Set(key.permissions ?? user.permissions);
        const userPermissions = new Set(user.permissions);
        const permissions = keyPermissions.intersection(userPermissions);

        return {
            uid: user.id,
            permissions: Array.from(permissions),
            jwk: key.jwk
        };
    })();

    const { payload } = await compactVerify(
        jws,
        jwk,
        {
            algorithms: ["ES256"],
            crit: {
                iat: true,
                url: true,
                nonce: true,
            }
        }
    );

    await enforceNonce(nonce, timeadd({ seconds: MAX_SIGNATURE_AGE_S * 2 }))
        .catch(() => {
            throw new Error("Nonce Replay Detected");
        });

    return {
        uid,
        permissions,
        url,
        payload
    };
}

