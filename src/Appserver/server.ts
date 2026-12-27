import { type Static, type TSchema, Type, type TypeBoxTypeProvider, TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { readdir } from 'fs/promises';
import { createRemoteJWKSet, errors, type JWTPayload, jwtVerify, type RemoteJWKSet } from 'jose';
import path from 'path';
import { type StaticDecode } from 'typebox';
import { Compile } from 'typebox/compile';

import cors from '@fastify/cors';

export { Type };

export type AppserverAutoloaderModule<TInput extends TSchema, TOutput extends TSchema> = {
    inputSchema: TInput;
    outputSchema: TOutput;
    handler: (data: Static<TInput>, user: AppserverUser) => Promise<Static<TOutput>>;
}

declare module 'fastify' {
    interface FastifyRequest {
        user: { id: string } | null;
    }
}

type AppserverUserConfig = {
    jwks: RemoteJWKSet;
    issuer: string;
    audience: string;
    scopesKey: string;
}
type AppserverUserData = {
    sub: string;
    permissions: string[];
}

export class AppserverUser {
    private readonly config: AppserverUserConfig;
    private readonly header: string | undefined;
    private _data: AppserverUserData | null = null;

    public get data(): Promise<AppserverUserData> {
        return (async () => {
            this._data ??= await AppserverUser.parseJwt(
                this.header,
                this.config
            );
            return this._data;
        })();
    }

    public constructor(config: AppserverUserConfig, header: string | undefined) {
        this.config = config;
        this.header = header;
    }

    public async enforce(permission: string) {
        const permissions = await this.permissions;
        if (!permissions.includes(permission))
            throw new AppserverAuthHandledError('MISSING_SCOPE', 'Access token scope is not valid.', false);
    }

    public get sub(): Promise<string> {
        return this.data.then(data => data.sub);
    }

    public get permissions(): Promise<string[]> {
        return this.data.then(data => data.permissions);
    }

    /**
     * 
     * @param header The JWT authorization header, the one containing the JWT. Both the format `Bearer <JWT>` and `<JWT>` are supported.
     * @returns 
     */
    private static async parseJwt(header: string | undefined, config: AppserverUserConfig): Promise<AppserverUserData> {
        const token = header?.replace(/^Bearer /, '');
        if (!token)
            throw new AppserverAuthHandledError('HEADER_MISSING', 'Missing or invalid authorization header', true);

        type Payload = JWTPayload;
        const payload = await (async () => {
            try {
                const { payload } = await jwtVerify<Payload>(token, config.jwks, {
                    issuer: config.issuer,
                    audience: config.audience,
                    requiredClaims: ['sub', 'iat', 'exp'],
                });

                return payload;
            } catch (err) {
                if (process.env.DEBUG?.toLowerCase() === 'true') {
                    console.warn(err);
                }

                if (err instanceof errors.JWTExpired)
                    throw new AppserverAuthHandledError('TOKEN_EXPIRED', 'Access token has expired.', true);
                if (
                    err instanceof errors.JWTInvalid
                    || err instanceof errors.JWTClaimValidationFailed
                    || err instanceof errors.JWSSignatureVerificationFailed
                    || err instanceof errors.JWSInvalid
                    || err instanceof errors.JWKSNoMatchingKey
                    || err instanceof errors.JOSEAlgNotAllowed
                )
                    throw new AppserverAuthHandledError('TOKEN_INVALID', 'Access token is invalid', true);
                if (err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid)
                    throw new Error(
                        'Failed to verify the access token against the identity provider JWKS.',
                        { cause: err },
                    );
                if (err instanceof Error)
                    throw err;

                throw new Error('Unexpected failure while verifying the access token.', {
                    cause: err
                });
            }
        })();

        if (!payload.sub)
            throw new Error('JOSE assert failed, sub is missing despite being required');

        const scopes = (() => {
            const data = payload[config.scopesKey];
            if (typeof data === 'string')
                return data.split(' ');
            if (Array.isArray(data))
                return data;
            return [];
        })();

        return {
            sub: payload.sub,
            permissions: scopes
        };
    }
}

export class Appserver {
    public readonly fastify = Fastify({ logger: true })
        .withTypeProvider<TypeBoxTypeProvider>();
    public readonly authConfig: AppserverUserConfig;

    private static async resolveAuth(baseUrl: string): Promise<{ jwks: RemoteJWKSet, issuer: string }> {
        const res = await fetch(`${baseUrl}/.well-known/openid-configuration`);
        if (!res.ok)
            throw new Error(`OIDC discovery failed: ${res.status}`);

        const config = await res.json() as {
            jwks_uri?: string,
            issuer?: string
        };
        if (!config?.jwks_uri)
            throw new Error('OIDC discovery failed: jwks_uri not found');
        if (!config.issuer)
            throw new Error('OIDC discovery failed: issuer not found');

        const jwksUrl = config.jwks_uri;
        const issuer = config.issuer;

        const jwks = createRemoteJWKSet(new URL(jwksUrl))

        return {
            jwks,
            issuer
        };
    }

    private readonly rpcBase: string;
    private constructor(rpcBase: string, authConfig: AppserverUserConfig) {
        this.rpcBase = rpcBase;
        this.authConfig = authConfig;
    }

    public static async create(audience: string, issuerUrl: string, origins: string[], rpcBase: string = '/exec', scopesKey: string = 'scope') {
        const { jwks, issuer } = await this.resolveAuth(issuerUrl);
        const authConfig: AppserverUserConfig = {
            jwks,
            issuer,
            audience,
            scopesKey
        };
        const appserver = new Appserver(rpcBase, authConfig);

        appserver.fastify.setValidatorCompiler(context => {
            if (context.httpPart !== 'body')
                return TypeBoxValidatorCompiler(context);

            const compiled = Compile(context.schema as TSchema);

            return value => {
                try {
                    return {
                        value: compiled.Decode(value),
                    };
                } catch (error) {
                    return {
                        error: error instanceof Error
                            ? error
                            : new Error('Invalid request body'),
                    };
                }
            };
        });

        appserver.fastify.setErrorHandler(
            appserver.handleError
                .bind(appserver)
        );

        appserver.fastify.addContentTypeParser(
            'application/octet-stream',
            { parseAs: 'buffer', bodyLimit: 64 * 1024 * 1024 },
            (_req, body, done) => {
                done(null, body);
            },
        );

        await appserver.fastify.register(cors, {
            origin: origins,
            methods: ['POST', 'OPTIONS'],
            maxAge: 600,
        })

        appserver.fastify.decorateRequest('user', null);

        return appserver;
    }

    public async listen(port: number) {
        await this.fastify.listen({
            port,
            host: '0.0.0.0'
        });
    }

    public registerRpc<
        TInput extends TSchema,
        TOutput extends TSchema,
    >(
        route: string,
        schema: {
            input: TInput;
            output: TOutput;
        },
        handler: (
            data: StaticDecode<TInput>,
            user: AppserverUser
        ) => Promise<Static<TOutput>>,
    ): void {
        const routeSchema: {
            body: TSchema;
            response: { 200: TSchema };
        } = {
            body: schema.input,
            response: {
                200: schema.output,
            },
        };

        this.fastify.post(
            `${this.rpcBase}/${route.replace(/^\/+/, '')}`,
            {
                schema: routeSchema,
            },
            async (request) => {
                const user = new AppserverUser(
                    this.authConfig,
                    request.headers.authorization
                );

                return handler(
                    request.body as StaticDecode<TInput>,
                    user
                );
            },
        );
    }

    private handleError(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
        if (error.validation)
            return reply
                .code(422)
                .send({
                    errors: error.validation,
                });

        if (error instanceof AppserverHandledError)
            return reply
                .status(error.status)
                .send({
                    code: error.code,
                    message: error.message,
                    details: error.details as unknown as Record<string, unknown>,
                });

        request.log.error({
            error: {
                name: (error as Error).name,
                message: (error as Error).message,
                stack: (error as Error).stack,
            }
        }, 'unhandled error');

        reply
            .status(500)
            .send({
                code: 'INTERNAL_ERROR',
                message: 'Internal server error',
            });
    }

    public async autoload(base: string): Promise<void> {
        const absBase = path.resolve(base);
        const files = await readdir(absBase, {
            recursive: true,
            withFileTypes: true
        });

        const jsFiles = files
            .filter(e => e.isFile() && e.name.endsWith('.js'));

        if (jsFiles.length === 0) {
            console.warn(
                `[appserver] autoload found no .js files in "${absBase}".`,
                `If you are using TypeScript, make sure the api directory is included in your tsconfig`,
                `and that you are pointing autoload at the compiled output directory, not the source.`
            );
            return;
        }

        for (const entry of jsFiles) {
            const fullPath = path.join(entry.parentPath, entry.name);

            const action = path
                .relative(absBase, fullPath)
                .replace(/\.js$/, '')
                .split(path.sep)
                .join('/');

            const ACTION_REGEX = /^([a-z0-9]+\/)*[a-z0-9]+$/;
            if (!ACTION_REGEX.test(action))
                throw new Error(`Invalid module path "${action}" — all segments must be lowercase alphanumeric`);

            const mod = await import(fullPath) as {
                default: AppserverAutoloaderModule<TSchema, TSchema>
            };
            const { inputSchema, outputSchema, handler } = mod.default;
            if (!inputSchema || !outputSchema || !handler)
                throw new Error(`Module "${fullPath}" must default export in the format AppserverAutoloaderModule`);

            this.registerRpc(action, {
                input: inputSchema,
                output: outputSchema,
            }, handler);
        }
    }
}

class AppserverHandledError<T extends TSchema = Record<string, never>> extends Error {
    public readonly status: number;
    public readonly code: string;
    public readonly details: T;

    constructor(code: string, message: string, status: number, details: T) {
        super(message);

        this.status = status;
        this.code = code;
        this.details = details;
    }
}

export class AppserverAuthHandledError extends AppserverHandledError {
    constructor(code: string, message: string, recoverable: boolean = false) {
        super(code, message, recoverable ? 401 : 403, {});
    }
}

export class AppserverUserHandledError<T extends TSchema = Record<string, never>> extends AppserverHandledError<T> {
    constructor(code: string, message: string, details: T) {
        super(code, message, 400, details ?? {});
    }
}


export const AppserverBase64Schema = ({
    minSize = 0,
    maxSize,
}: {
    minSize?: number;
    maxSize: number;
}) => Type.Codec(
    Type.String({
        minLength: Math.ceil(minSize * 4 / 3),
        maxLength: 4 * Math.ceil(maxSize / 3),
        contentEncoding: 'base64',
    })
)
    .Decode(value => {
        const buffer = Buffer.from(value, 'base64');
        if (buffer.length < minSize || buffer.length > maxSize)
            throw new Error('Invalid decoded Base64 length');

        return buffer;
    })
    .Encode(value => {
        if (value.length < minSize || value.length > maxSize)
            throw new Error('Invalid binary length');

        return value.toString('base64');
    });