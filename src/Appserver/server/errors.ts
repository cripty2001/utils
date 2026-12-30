import { ErrorRequestHandler, type Express } from "express";
import { TSchema } from "typebox";
import { TLocalizedValidationError } from "typebox/error";

export class AppserverHandledError<T extends TSchema = Record<string, never>> extends Error {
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

export class AppserverValidationHandledError extends AppserverHandledError<{ path: string, message: string, all: TLocalizedValidationError[] }> {
    constructor(errors: TLocalizedValidationError[]) {
        const e = errors[0];
        const path = e.instancePath ?? 'UnknownPath';
        const message = e.message ?? 'UnknownMessage';

        super('VALIDATION_ERROR', `Failed validating request body @ ${path}: ${message}`, 422, {
            path: path,
            message: message,
            all: errors
        });
    }

    public static from(errors: TLocalizedValidationError[]): AppserverValidationHandledError {
        return new AppserverValidationHandledError(errors);
    }
}

export function registerErrorHandler(app: Express) {
    const handler: ErrorRequestHandler = (err, req, res, next) => {
        if (err instanceof AppserverHandledError)
            return res
                .status(err.status)
                .send({
                    code: err.code,
                    message: err.message,
                    details: err.details as unknown as Record<string, unknown>,
                });

        console.warn('Error handling route', err);

        res
            .status(500)
            .send({
                code: 'INTERNAL_ERROR',
                message: 'Internal server error',
            });
    }
    app.use(handler);
}
