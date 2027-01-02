import express, { type Express } from "express";

import { AppserverHandledError, registerErrorHandler } from "./errors.js";
import { authenticateJws } from "./jws.js";
import { AppserverRpc } from "./rcp.js";

import { glob } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export { Type } from "typebox";
export { AppserverRpcConfig, AppserverRpcHandler } from "./rcp.js";

export type AppserverKeyModel = {
    sub: string;
    permissions: string[];
};

export class Appserver {
    private readonly getKey: (jwk_thumbprint: string) => Promise<AppserverKeyModel | null>;
    private readonly enforceNonce: (nonce: string, expiration: Date) => Promise<void>;
    public readonly rpc: AppserverRpc = new AppserverRpc();

    private readonly MAX_SIGNATURE_AGE_S: number;
    private readonly BASE_URL: URL;

    private constructor(
        app: Express,
        getKey: (jwk_thumbprint: string) => Promise<AppserverKeyModel | null>,
        enforceNonce: (nonce: string, expiration: Date) => Promise<void>,
        MAX_SIGNATURE_AGE_S: number,
        BASE_URL: string | URL,
        paths: {
            rpc?: string
        }
    ) {
        this.getKey = getKey;
        this.enforceNonce = enforceNonce;
        this.MAX_SIGNATURE_AGE_S = MAX_SIGNATURE_AGE_S;
        this.BASE_URL = new URL(BASE_URL);

        if (!this.BASE_URL.origin)
            throw new Error("Invalid base URL, must be a full qualified URL including the scheme");

        this.mountRpc(app, paths.rpc);
        registerErrorHandler(app);
    }

    public static create(
        app: Express,
        getKey: (jwk_thumbprint: string) => Promise<AppserverKeyModel | null>,
        enforceNonce: (nonce: string, expiration: Date) => Promise<void>,
        MAX_SIGNATURE_AGE_S: number,
        BASE_URL: string | URL,
        paths: {
            rpc?: string
        }
    ): Appserver {
        return new Appserver(app, getKey, enforceNonce, MAX_SIGNATURE_AGE_S, BASE_URL, paths);
    }

    private async mountRpc(
        app: Express,
        path: string = 'rpc'
    ): Promise<void> {
        app.post(
            `/${path.replace(/^\//, '')}`,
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
                const urlPrefix = `${this.BASE_URL.toString().replace(/\/$/, '')}/${path.replace(/^\//, '')}`
                const { payload, kid, url } = await authenticateJws(
                    body,
                    {
                        urlPrefix,
                        maxSignatureAge: this.MAX_SIGNATURE_AGE_S
                    },
                    {
                        enforceNonce: this.enforceNonce
                    }
                );

                // Hydrating user
                const user = await this.getKey(kid);

                // Extracting action
                const action = url.slice(urlPrefix.length).replace(/^\//, '');

                // Dispatching request
                const result = await this.rpc.dispatch(action, payload, user, body);

                // Returning result
                res
                    .status(200)
                    .set('Content-Type', 'application/json')
                    .json(result);
            }
        );
    }
}

export async function autoloadRpc(base: string, instance: Appserver): Promise<void> {
    const cwd = path.resolve(base);

    for await (const entry of glob('**/*.js', {
        cwd,
    })) {
        const action = path.relative(cwd, entry)
            .replace(/\.js$/, '')
            .split(path.sep)
            .join('/');

        if (!AppserverRpc.sanitizeRoute(action))
            throw new Error(`Invalid module path "${action}"`);

        const cfg = await import(
            pathToFileURL(entry).href
        );

        if (
            typeof cfg.handler !== 'function' ||
            typeof cfg.schema.input !== 'object' ||
            typeof cfg.schema.output !== 'object'
        ) {
            throw new TypeError(
                `Module "${entry}" default export must conform to AppserverRpcConfig`
            );
        }

        instance.rpc.register(action, cfg.schema, cfg.handler);
    }
}