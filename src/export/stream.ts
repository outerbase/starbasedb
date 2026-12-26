export function streamFromAsyncGenerator(
    generator: AsyncGenerator<string, unknown, void>
): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder()

    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { value, done } = await generator.next()
                if (done) {
                    controller.close()
                    return
                }
                controller.enqueue(encoder.encode(value ?? ''))
            } catch (error) {
                controller.error(error)
            }
        },
        async cancel() {
            await generator.return(undefined as never)
        },
    })
}

export async function collectStreamText(
    stream: ReadableStream<Uint8Array>
): Promise<string> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ''

    while (true) {
        const { value, done } = await reader.read()
        if (done) {
            break
        }
        text += decoder.decode(value, { stream: true })
    }

    text += decoder.decode()
    return text
}
