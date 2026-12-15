import type { ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * Any OpenAI-compatible endpoint that exposes a vision-capable model,
 * e.g. OpenAI, Azure OpenAI (compatible mode), Ollama, LM Studio,
 * vLLM, llama.cpp, OpenRouter, Together, Groq, ...
 *
 * Used by the xSaber node to convert handwritten notes into computer text.
 */
export class XsaberOcrApi implements ICredentialType {
	name = 'xsaberOcrApi';

	displayName = 'xSaber OCR API';

	documentationUrl = 'https://platform.openai.com/docs/guides/vision';

	properties: INodeProperties[] = [
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.openai.com/v1',
			required: true,
			placeholder: 'https://api.openai.com/v1',
			hint: 'OpenAI-compatible base URL. The node appends /chat/completions.',
		},
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: false,
			hint: 'Leave empty only for local endpoints that do not require a key (e.g. some Ollama or LM Studio setups).',
		},
		{
			displayName: 'Organization / Project ID',
			name: 'organization',
			type: 'string',
			default: '',
			required: false,
		},
	];
}

// n8n's package loader resolves the exported constructor by the credential file's basename (`xsaberOcrApi`).
export { XsaberOcrApi as xsaberOcrApi };