/**
 * Handwriting -> computer text via any OpenAI-compatible vision model.
 *
 * Works with OpenAI, Azure OpenAI (compatible mode), OpenRouter, Ollama,
 * LM Studio, vLLM, llama.cpp server, Together, Groq, ...
 */
export interface VisionOcrOptions {
	baseUrl: string;
	apiKey: string;
	organization?: string;
	model: string;
	/** Instruction sent together with the image. */
	prompt: string;
	detail?: 'low' | 'high' | 'auto';
	temperature?: number;
	maxTokens?: number;
	/** Extra request fields merged into the JSON body. */
	extraBody?: Record<string, unknown>;
	signal?: AbortSignal;
}

export class VisionOcrError extends Error {
	constructor(
		message: string,
		public readonly statusCode?: number,
		public readonly body?: string,
	) {
		super(message);
		this.name = 'VisionOcrError';
	}
}

/** Default instruction: transcribe handwriting, keep structure, no commentary. */
export const DEFAULT_OCR_PROMPT = [
	'This is a page of handwritten notes.',
	'Transcribe ALL handwritten text into plain computer text.',
	'Preserve the reading order as best you can (top to bottom, left to right).',
	'Use Markdown headings for titles, "- " for list items and fenced code blocks for code.',
	'Reproduce numbers, symbols and formulas accurately.',
	'Do NOT add commentary, explanations or a preamble - output only the transcription.',
	'If a region contains only drawings, diagrams or scribbles with no words, describe it briefly in one line starting with "[diagram]".',
].join('\n');

function joinUrl(baseUrl: string, path: string): string {
	return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * Sends one PNG to the vision model and returns the transcribed text.
 * Throws {@link VisionOcrError} on HTTP or protocol failures.
 */
export async function recognizeHandwriting(
	imagePng: Buffer,
	opts: VisionOcrOptions,
): Promise<string> {
	const url = joinUrl(opts.baseUrl, '/chat/completions');

	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
	};
	if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
	if (opts.organization) headers['OpenAI-Organization'] = opts.organization;

	const body: Record<string, unknown> = {
		model: opts.model,
		temperature: opts.temperature ?? 0,
		messages: [
			{
				role: 'user',
				content: [
					{ type: 'text', text: opts.prompt || DEFAULT_OCR_PROMPT },
					{
						type: 'image_url',
						image_url: {
							url: `data:image/png;base64,${imagePng.toString('base64')}`,
							detail: opts.detail ?? 'high',
						},
					},
				],
			},
		],
		...opts.extraBody,
	};
	if (opts.maxTokens !== undefined && opts.maxTokens > 0) body.max_tokens = opts.maxTokens;

	let res: Response;
	try {
		res = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: opts.signal,
		});
	} catch (err) {
		throw new VisionOcrError(
			`Could not reach the vision endpoint at ${url}: ${(err as Error).message}`,
		);
	}

	const text = await res.text();
	if (!res.ok) {
		throw new VisionOcrError(
			`Vision model request failed: HTTP ${res.status} ${res.statusText} - ${text.slice(0, 500)}`,
			res.status,
			text,
		);
	}

	let parsed: any;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new VisionOcrError(`Vision model returned non-JSON response: ${text.slice(0, 500)}`);
	}

	const content = parsed?.choices?.[0]?.message?.content;
	if (typeof content === 'string') return content.trim();

	// Some compatible servers return an array of content parts.
	if (Array.isArray(content)) {
		const joined = content
			.map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
			.join('')
			.trim();
		if (joined) return joined;
	}

	// OpenRouter-style `choices[0].message.reasoning` fallbacks etc.
	if (typeof parsed?.choices?.[0]?.text === 'string') return parsed.choices[0].text.trim();

	throw new VisionOcrError(
		`Vision model response contained no text: ${text.slice(0, 500)}`,
		undefined,
		text,
	);
}
