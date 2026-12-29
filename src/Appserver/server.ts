import cors from '@fastify/cors';
import { type Static, type TSchema, Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Value } from '@sinclair/typebox/value';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { readdir } from 'fs/promises';
import { decodeProtectedHeader, errors, JWK, type JWTPayload, jwtVerify } from 'jose';
import path from 'path';

export const API_CALL_TYP = 'vnd.cloud.iosigno.api-call+jwt';

export { Type };

export type AppserverUser = {
    id: string,
    enforce: (scope: string) => void
}

declare module 'fastify' {
    interface FastifyRequest {
        user: AppserverUser | null;
    }
}

export type AppserverHealthcheck = () => Promise<string | undefined>;
export class AppserverHealtcheckError extends Error {
    constructor(message: string) {
        super(message);
    }
}

export class Appserver {
    public readonly fastify = Fastify({ logger: true })
        .withTypeProvider<TypeBoxTypeProvider>();

    private readonly getUser: (kid: string) => Promise<{ sub: string, scopes: string[], key: JWK } | null>;
    private readonly audience: string;
    private healtchecks: AppserverHealthcheck[] = [];

    // private static async resolveAuth(baseUrl: string): Promise<{ jwks: RemoteJWKSet, issuer: string }> {
    //     const res = await fetch(`${baseUrl}/.well-known/openid-configuration`);
    //     if (!res.ok)
    //         throw new Error(`OIDC discovery failed: ${res.status}`);

    //     const config = await res.json() as {
    //         jwks_uri?: string,
    //         issuer?: string
    //     };
    //     if (!config?.jwks_uri)
    //         throw new Error('OIDC discovery failed: jwks_uri not found');
    //     if (!config.issuer)
    //         throw new Error('OIDC discovery failed: issuer not found');

    //     const jwksUrl = config.jwks_uri;
    //     const issuer = config.issuer;

    //     const jwks = createRemoteJWKSet(new URL(jwksUrl))

    //     return {
    //         jwks,
    //         issuer
    //     };
    // }

    private constructor(
        getUser: (kid: string) => Promise<{ sub: string, key: JWK, scopes: string[] } | null>,
        audience: string
    ) {
        this.getUser = getUser;
        this.audience = audience;
    }

    public static async create(
        getUser: (kid: string) => Promise<{ sub: string, key: JWK, scopes: string[] } | null>,
        audience: string,
        corsOptions: { origins: string[] },
    ) {
        const appserver = new Appserver(getUser, audience);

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
            origin: corsOptions.origins,
            maxAge: 60,
        });

        appserver.fastify.decorateRequest('user', null);

        appserver.fastify.get('/health', async (_request, reply) => {
            try {
                for (const cb of appserver.healtchecks) {
                    const result = await cb();

                    if (result !== undefined)
                        throw new AppserverHealtcheckError(result);
                }
            }
            catch (error) {
                reply
                    .status(500)
                    .send({
                        error: (error instanceof AppserverHealtcheckError) ? error.message : 'Internal server error',
                    });
            }

            reply
                .status(200)
                .send('ok');
        });

        return appserver;
    }

    public async listen(port: number) {
        await this.fastify.listen({
            port,
            host: '0.0.0.0'
        });
    }

    /**
     * Register a healthcheck callback.
     * @param cb - A callback that contain an healtcheck to run. Return a string or throw an AppserverHealtcheckError if you want to display an error message. Return undefined if the healthcheck is successful. Any other error will fail the healtcheck with a generic error message.
     * @remarks This function can be called multiple times. All registered healtcheck will be run every time the /health endpoint is hit. If even a single one of them fail, health will return a 500 status code.
     */
    public registerHealth(cb: AppserverHealthcheck): void {
        this.healtchecks.push(cb);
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
        handler: (data: Static<TInput>, user: AppserverUser) => Promise<Static<TOutput>>,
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
            `/exec/${route.replace(/^\/+/, '')}`,
            { schema: routeSchema },
            async (request) => {
                if (!request.body || typeof request.body !== 'string')
                    throw new AppserverUserHandledError('INVALID_REQUEST_BODY', 'Request body must be a JWS string', {});
                const body = request.body;

                const user = await (async () => {
                    const header = decodeProtectedHeader(body);
                    if (!header?.kid)
                        throw new AppserverUserHandledError('INVALID_REQUEST_KID_MISSING', 'Missing kid in JWS header', {});

                    const user = await this.getUser(header.kid);
                    if (user === null)
                        throw new AppserverAuthHandledError('INVALID_REQUEST_KID_NOTFOUND', 'Kid not found in user database', false);

                    return user;
                })();

                const { payload: unsafePayload } = await jwtVerify(
                    request.body,
                    user.key,
                    {
                        typ: API_CALL_TYP,
                        algorithms: ['ES256'],
                        audience: this.audience,
                        requiredClaims: [],
                        maxTokenAge: 30,
                    },
                );

                if (!Value.Check(schema.input, unsafePayload)) {
                    const errors = [...Value.Errors(
                        ATTESTATION_PAYLOAD_SCHEMA,
                        unsafePayload,
                    )];

                    // Handle or log errors here.
                    throw new Error('Invalid attestation payload');
                }

                return handler(request.body as Static<TInput>, {
                    id: user.sub,
                    enforce: (scope: string) => {
                        if (!user.scopes.includes(scope))
                            throw new AppserverAuthHandledError('MISSING_SCOPE', `Your access token does not contain the required scope "${scope}".`, false);
                    }
                });
            },
        );
    }

    private parseAuth() {
        return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
            const token = request.headers.authorization;
            if (!token || !token.startsWith('Bearer '))
                throw new AppserverAuthHandledError('HEADER_MISSING', 'Missing or invalid authorization header', true);

            type Payload = JWTPayload & { scope?: string };
            const payload = await (async () => {
                try {
                    const { payload } = await jwtVerify<Payload>(token.slice(7), this.jwks, {
                        issuer: this.issuer,
                        audience: this.audience,
                        requiredClaims: ['sub'],
                    });

                    return payload;
                } catch (err) {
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

            const scopes = payload.scope?.split(' ') ?? [];

            if (!payload.sub)
                throw new Error('JOSE assert failed, sub is missing despite being required');

            request.user = {
                id: payload.sub,
                enforce: (scope: string) => {
                    const prefixed = scope.startsWith(`${this.audience}/`) ?
                        scope :
                        `${this.audience}/${scope}`;

                    if (!scopes.includes(prefixed))
                        throw new AppserverAuthHandledError('MISSING_SCOPE', `Your access token does not contain the required scope "${scope}".`, false);
                }
            };
        };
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

            const mod = await import(fullPath) as { default: (app: Appserver, path: string) => void };
            if (!mod.default)
                throw new Error(`Module "${fullPath}" must have a default export containing a registering function (register(app: Appserver) => void)`);

            mod.default(this, action);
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