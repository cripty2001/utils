import cors from '@fastify/cors';
import { type Static, type TSchema, Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { readdir } from 'fs/promises';
import { decodeProtectedHeader, JWK, jwtVerify } from 'jose';
import path from 'path';
import { Compile } from 'typebox/schema';

export const API_CALL_TYP = 'vnd.cloud.iosigno.api-call+jwt';

export { Type };

export type AppserverUser = {
    id: string,
    enforce: (scope: string) => void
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

    private constructor(
        getUser: (kid: string) => Promise<{ sub: string, key: JWK, scopes: string[] } | null>,
        audience: string
    ) {
        this.getUser = getUser;
        this.audience = audience;

        this.fastify.setErrorHandler(
            Appserver.errorHandler.bind(this)
        );

        this.fastify.addContentTypeParser(
            'application/octet-stream',
            { parseAs: 'buffer', bodyLimit: 64 * 1024 * 1024 },
            (_req, body, done) => done(null, body)
        );
        this.fastify.addContentTypeParser(
            'application/jose',
            { parseAs: 'string' },
            (_request, body, done) => done(null, body),
        );

        this.fastify.get('/health', this.routeHealtcheck.bind(this));
    }

    public static async create(
        getUser: (kid: string) => Promise<{ sub: string, key: JWK, scopes: string[] } | null>,
        audience: string,
        corsOptions: { origins: string[] },
    ) {
        const appserver = new Appserver(getUser, audience);

        await appserver.fastify.register(cors, {
            origin: corsOptions.origins,
            maxAge: 60,
        });

        return appserver;
    }

    public async listen(port: number) {
        await this.fastify.listen({
            port,
            host: '0.0.0.0'
        });
    }

    private async routeHealtcheck(request: FastifyRequest, reply: FastifyReply) {
        try {
            for (const cb of this.healtchecks) {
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
            maxSize: number;
        },
        handler: (data: Static<TInput>, user: AppserverUser) => Promise<Static<TOutput>>,
    ): void {
        if (!route.match(/^([a-z0-9]+\/)*[a-z0-9]+$/))
            throw new Error(`Invalid route "${route}" — all segments must be lowercase alphanumeric and separated by a slash`);

        const validator = Compile(
            Type.Object({
                aud: Type.Literal(this.audience),
                iat: Type.Number(),
                exp: Type.Optional(Type.Number()),
                action: Type.Literal(route),
                input: Type.Unsafe<Static<TInput>>(schema.input),
                jti: Type.String(),
            })
        )

        this.fastify.post<{
            Body: string;
            Reply: {
                200: unknown;
            };
        }>(
            `/exec/${route}`,
            {
                bodyLimit: schema.maxSize,
                schema: {
                    body: Type.String({
                        minLength: 1,
                        maxLength: schema.maxSize,
                    }),
                    response: {
                        200: schema.output,
                    },
                },
            },
            async (request, reply) => {
                const user = await (async () => {
                    const header = decodeProtectedHeader(request.body);
                    if (!header?.kid || typeof header.kid !== 'string')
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

                if (!validator.Check(unsafePayload)) {
                    const [, errors] = validator.Errors(unsafePayload);
                    const e = errors[0];

                    throw new AppserverValidationHandledError(e.instancePath, e.message);
                }

                const result = await handler(unsafePayload.input as Static<TInput>, {
                    id: user.sub,
                    enforce: (scope: string) => {
                        if (!user.scopes.includes(scope))
                            throw new AppserverAuthHandledError('MISSING_SCOPE', `Your access token does not contain the required scope "${scope}".`, false);
                    }
                });

                await reply
                    .code(200)
                    .send(result);
            },
        );
    }

    private static errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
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

export class AppserverValidationHandledError extends AppserverHandledError<{ path: string, message: string }> {
    constructor(path: string, message: string) {
        super('VALIDATION_ERROR', `Failed validating request body @ ${path}: ${message}`, 422, {
            path: path,
            message: message,
        });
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