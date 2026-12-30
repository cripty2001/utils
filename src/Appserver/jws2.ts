
import express, { type Express } from "express";
import { calculateJwkThumbprint, compactVerify, EmbeddedJWK } from "jose";
import Type, { Static, StaticDecode, TSchema } from "typebox";
import { Compile, Validator } from "typebox/schema";
import { enforceSchema, timeadd } from "../index.js";

import { AppserverHandledError, AppserverValidationHandledError } from "./server/errors.js";

export type AppserverKeyModel = {
    thumbprint: string;
    sub: string;
    nbf: Date;
    exp: Date;
    permissions: string[];
};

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

export type AppserverRpcHandler<I extends TSchema, O extends TSchema> = {
    schema: {
        input: I;
        output: O;
    };
    handler: (payload: Static<I>, user: AppserverRpcUser | null) => Promise<Static<O>>;
}

export type AppserverRpcUser = {
    id: string;
    enforce(permission: string): Promise<void>;
};

export class Appserver {
    private readonly getKey: (jwk_thumbprint: string) => Promise<AppserverKeyModel | null>;
    private readonly enforceNonce: (nonce: string, expiration: Date) => Promise<void>;
    public readonly dispatcher: AppserverRpcDispatcher = new AppserverRpcDispatcher();

    private readonly MAX_SIGNATURE_AGE_S: number;
    private readonly BASE_URL: string;

    private rpcHandlers: Map<string, {
        handler: (payload: any, user: AppserverRpcUser | null) => Promise<unknown>
    }> = new Map();

    constructor(
        getKey: (jwk_thumbprint: string) => Promise<AppserverKeyModel | null>,
        enforceNonce: (nonce: string, expiration: Date) => Promise<void>,
        MAX_SIGNATURE_AGE_S: number,
        BASE_URL: string
    ) {
        this.getKey = getKey;
        this.enforceNonce = enforceNonce;
        this.MAX_SIGNATURE_AGE_S = MAX_SIGNATURE_AGE_S;
        this.BASE_URL = BASE_URL;
    }

    public async mountRpc(
        app: Express,
        base: URL
    ): Promise<void> {
        const pathname = base.pathname;
        const origin = base.origin;
        if (!origin)
            throw new Error("Invalid base URL, must be a full qualified URL including the scheme");

        app.post(
            pathname,
            (req, res, next) => {
                if (!req.is('application/jose'))
                    throw new AppserverHandledError("INVALID_CONTENTTYPE", "Expected application/jose", 415, req.url);

                next();
            },
            express.raw({
                type: 'application/jose',
                limit: '100mb',
                inflate: false
            }),
            async (req, res) => {
                // Extracting body
                const body = req.body.toString();
                if (!body)
                    throw new AppserverHandledError("INVALID_BODY", "Unparsable body", 400, req.url);

                // Authenticating request
                const { payload, user, url } = await this.authenticate(body);

                //  Extracting action
                if (!url.startsWith(base.toString()))
                    throw new AppserverHandledError("INVALID_URL", "You are attempting contacting the wrong server", 404, url);
                const action = url.slice(base.toString().length).replace(/^\//, '');

                // Dispatching request
                const result = await this.dispatcher.dispatch(action, payload, user);

                // Returning result
                res
                    .status(200)
                    .set('Content-Type', 'application/json')
                    .json(result);
            }
        );
    }

    private async authenticate(jws: string): Promise<{ payload: any, user: AppserverRpcUser | null, url: string }> {
        // Enforcing signature and security constraints
        const { kid, payload, url } = await (async () => {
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

            const header = enforceSchema(
                HeaderSchema,
                unsafeHeader,
                {
                    validator: HeaderValidator,
                    buildError: AppserverValidationHandledError.from
                }
            );

            const now = Math.floor(Date.now() / 1000);
            const { iat, nbf, exp } = header;

            if (iat && iat > now)
                throw new Error("Signature issued in the future");

            if (exp < now)
                throw new Error("Signature expired");
            if (nbf > now)
                throw new Error("Signature not yet valid");

            if (exp - nbf > this.MAX_SIGNATURE_AGE_S)
                throw new Error("Signature validity period too long");

            await this.enforceNonce(header.nonce, timeadd({ seconds: this.MAX_SIGNATURE_AGE_S * 2 }))
                .catch(() => {
                    throw new Error("Nonce Replay Detected");
                });

            return {
                url: header.url,
                kid: await calculateJwkThumbprint(key),
                payload,
            };
        })();

        // Authenticating
        const user = await (async () => {
            const key = await this.getKey(kid);
            if (!key)
                return null;

            if (key.nbf > new Date())
                throw new Error("Key not yet valid");
            if (key.exp < new Date())
                throw new Error("Key expired");

            return {
                id: key.sub,
                permissions: key.permissions,
            };
        })();

        return {
            payload,
            url,
            user: user && {
                id: user.id,
                enforce: async (permission) => {
                    if (!user.permissions.includes(permission))
                        throw new AppserverHandledError("MISSING_PERMISSION", "You don't have permission to perform this action", 403, url);
                }
            },
        };
    }
}

type AppserverRpcDispatcherHandler<I extends TSchema, O extends TSchema> = {
    schema: {
        input: I;
        output: O;
    };
    validator: {
        input: Validator<I>;
        output: Validator<O>;
    }
    handler: (payload: StaticDecode<I>, user: AppserverRpcUser | null) => Promise<StaticDecode<O>>;
}

class AppserverRpcDispatcher {
    public static sanitizeRoute(route: string): string {
        const clean = route.replace(/^\//, '');

        const ACTION_REGEX = /^([a-z0-9]+\/)*[a-z0-9]+$/;
        if (!ACTION_REGEX.test(clean))
            throw new Error(`Invalid rpc route "${route}" — all segments must be lowercase alphanumeric and separated by a slash`);

        return clean;
    }

    private rpcHandlers: Map<string, AppserverRpcDispatcherHandler<any, any>> = new Map();

    public async dispatch(action: string, payload: any, user: AppserverRpcUser | null): Promise<any> {
        const h = this.rpcHandlers.get(action);
        if (!h)
            throw new AppserverHandledError("RPC_NOTFOUND", "Requested RCP endpoint is not registered", 404, action);


        const input = enforceSchema(h.schema.input, payload, {
            validator: h.validator.input,
            buildError: AppserverValidationHandledError.from
        });

        const unsafeOutput = await h.handler(input, user);

        const output = enforceSchema(
            h.schema.output,
            unsafeOutput, {
            validator: h.validator.output,
            buildError: (e) => new Error(`Handler returned invalid output, (${JSON.stringify(e)})`)
        }
        );

        return output;
    }

    public registerRpcAuth<
        TInput extends TSchema,
        TOutput extends TSchema,
    >(
        route: string,
        schema: {
            input: TInput;
            output: TOutput;
        },
        handler: (data: StaticDecode<TInput>, user: AppserverRpcUser) => Promise<Static<TOutput>>,
    ): void {
        this.registerRpc(route, schema, (data, user) => {
            if (!user)
                throw new AppserverHandledError("UNAUTHORIZED", "Unauthorized", 401, route);

            return handler(data, user);
        });
    }

    public registerRpcAnon<
        TInput extends TSchema,
        TOutput extends TSchema,
    >(
        route: string,
        schema: {
            input: TInput;
            output: TOutput;
        },
        handler: (data: StaticDecode<TInput>) => Promise<Static<TOutput>>,
    ): void {
        this.registerRpc(route, schema, (data) => handler(data));
    }

    private registerRpc<
        TInput extends TSchema,
        TOutput extends TSchema,
    >(
        route: string,
        schema: {
            input: TInput;
            output: TOutput;
        },
        handler: (data: StaticDecode<TInput>, user: AppserverRpcUser | null) => Promise<Static<TOutput>>,
    ): void {
        this.rpcHandlers.set(AppserverRpcDispatcher.sanitizeRoute(route), {
            schema,
            validator: {
                input: Compile(schema.input),
                output: Compile(schema.output)
            },
            handler: handler,
        });
    }
}