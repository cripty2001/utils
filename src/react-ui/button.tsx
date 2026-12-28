import { Loader2 } from "lucide-react";
import { useState } from "react";


export type ButtonProps = {
    onClick: <T>() => void | T | Promise<void> | Promise<T>;
    children: React.ReactElement
    className?: string
    onError?: (error: unknown) => void
    loader?: React.ReactElement
}

export default function Button({ onClick, children, className, onError, loader }: ButtonProps) {
    const Loader = loader ?? <Loader2 style={{
        width: '1rem',
        height: '1rem',
        animation: 'spin 1s linear infinite',
    }} />

    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const handleClick = async () => {
        if (loading) return;
        setLoading(true);
        setError(null);
        (async () => {
            const p = onClick()
            if (p instanceof Promise) {
                await p
            }
        })()
            .catch(e => {
                console.trace("Caught error in button", e)
                const handleError = onError
                    ?? ((err: unknown) => setError(err instanceof Error ? err.message : "Unknown error"));
                handleError(e);
            })
            .finally(() => setLoading(false))
    }
    return (
        <>
            <div className="flex flex-col h-full w-full gap-2">
                <button
                    onClick={handleClick}
                    className={className}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        textAlign: 'center',
                        cursor: 'pointer',
                    }}
                >
                    {loading ?
                        Loader :
                        children
                    }
                </button>
                {error && <div style={{
                    color: '#ef4444'
                }}>{error}</div>}
            </div>
        </>
    )
}
