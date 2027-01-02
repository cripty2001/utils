import { Static, StaticDecode, TSchema } from "typebox";
import { Compile, Validator } from "typebox/schema";
import { enforceSchema } from "../../index.js";
import { AppserverHandledError, AppserverValidationHandledError } from "./errors.js";

export type AppserverRpcHandler = {
    schema: {
        input: TSchema;
        output: TSchema;
    };
    validator: {
        input: Validator;
        output: Validator;
    }
    handler: (
        data: any,
        getUser: () => Promise<{ sub: string, enforce: (permission: string) => void }>,
        raw: string
    ) => Promise<any>;
}

export type AppserverRpcConfig<I extends TSchema, O extends TSchema> = {
    schema: {
        input: I;
        output: O;
    };
    handler: (payload: Static<I>, getUser: () => Promise<{ sub: string, enforce: (permission: string) => void }>) => Promise<Static<O>>;
}

export class AppserverRpc {
    public static sanitizeRoute(route: string): string {
        const clean = route.replace(/^\//, '');

        const ACTION_REGEX = /^([a-z0-9]+\/)*[a-z0-9]+$/;
        if (!ACTION_REGEX.test(clean))
            throw new Error(`Invalid rpc route "${route}" — all segments must be lowercase alphanumeric and separated by a slash`);

        return clean;
    }

    private rpcHandlers: Map<string, AppserverRpcHandler> = new Map();

    public async dispatch(action: string, payload: any, user: { sub: string, permissions: string[] } | null, raw: string): Promise<any> {
        const h = this.rpcHandlers.get(action);
        if (!h)
            throw new AppserverHandledError("RPC_NOTFOUND", "Requested RCP endpoint is not registered", 404, action);


        const input = enforceSchema(h.schema.input, payload, {
            validator: h.validator.input,
            buildError: AppserverValidationHandledError.from
        });

        const getUser: () => Promise<{ sub: string, enforce: (permission: string) => void }> = async () => {
            if (!user)
                throw new AppserverHandledError("UNAUTHORIZED", "Unauthorized", 401, action);

            return {
                sub: user.sub,
                enforce: (permission: string) => {
                    if (!user.permissions.includes(permission))
                        throw new AppserverHandledError("INSUFFICIENT_PERMISSIONS", `You don't have permission to perform this action. Required: ${permission}`, 403, {
                            required: permission,
                            route: action
                        });
                }
            }
        };

        const unsafeOutput = await h.handler(input, getUser, raw);

        const output = enforceSchema(
            h.schema.output,
            unsafeOutput, {
            validator: h.validator.output,
            buildError: (e) => new Error(`Handler returned invalid output, (${JSON.stringify(e)})`)
        }
        );

        return output;
    }

    public register<
        TInput extends TSchema,
        TOutput extends TSchema,
    >(
        action: string,
        schema: {
            input: TInput;
            output: TOutput;
        },
        handler: (data: StaticDecode<TInput>, getUser: () => Promise<{ sub: string, enforce: (permission: string) => void }>) => Promise<Static<TOutput>>,
    ): void {
        this.rpcHandlers.set(AppserverRpc.sanitizeRoute(action), {
            schema,
            validator: {
                input: Compile(schema.input),
                output: Compile(schema.output)
            },
            handler: handler,
        });
    }
}