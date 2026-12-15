import {
	NodeConnectionTypes,
	NodeOperationError,
	type IBinaryData,
	type ICredentialDataDecryptedObject,
	type ICredentialTestFunctions,
	type ICredentialsDecrypted,
	type IDataObject,
	type IExecuteFunctions,
	type ILoadOptionsFunctions,
	type INodeCredentialTestResult,
	type INodeExecutionData,
	type INodeListSearchResult,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';
import { DEFAULT_OCR_PROMPT, recognizeHandwriting } from '../../lib/ocr';
import {
	normalizeFolderPath,
	SaberClient,
	type LoadedNote,
	type RemoteNoteIndexEntry,
} from '../../lib/saber/client';
import {
	exportNoteToPdf,
	exportNoteToSba,
	parsePageSelection,
	renderPagePng,
	resolveExportPageIndices,
} from '../../lib/saber/export';
import { allPages, isPageEmpty } from '../../lib/saber/note';
import type { DavCredential } from '../../lib/webdav';

type Scope = 'page' | 'document' | 'folder';
type OutputFormat = 'pdf' | 'png' | 'sba';
type LinkedFilesMode = 'sameFormat' | 'original' | 'both';
type OcrTarget = 'all' | 'selectedPages' | 'selectedDocuments';

interface XsaberApiCredentials {
	nextcloudUrl: string;
	username: string;
	password: string;
	encryptionPassword: string;
}

interface XsaberOcrCredentials {
	baseUrl: string;
	apiKey?: string;
	organization?: string;
}

function getResourceLocatorValue(raw: unknown): string {
	if (typeof raw === 'string') return raw.trim();
	if (raw && typeof raw === 'object' && 'value' in raw) {
		const val = (raw as { value?: unknown }).value;
		return typeof val === 'string' ? val.trim() : '';
	}
	return '';
}

function matchesDocumentFilter(entry: RemoteNoteIndexEntry, filterSpec: string): boolean {
	const tokens = filterSpec
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (tokens.length === 0) return true;

	const candidates = [
		entry.notePath.toLowerCase(),
		entry.localPath.toLowerCase(),
		entry.name.toLowerCase(),
	];

	return tokens.some((token) => {
		const lower = token.toLowerCase();
		if (lower.includes('*')) {
			const escaped = lower.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
			const re = new RegExp(`^${escaped}$`);
			return candidates.some((c) => re.test(c));
		}
		return candidates.some((c) => c.includes(lower));
	});
}

function toDavCred(cred: XsaberApiCredentials): DavCredential {
	return {
		baseUrl: cred.nextcloudUrl,
		username: cred.username,
		password: cred.password,
	};
}

export class Xsaber implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'xSaber',
		name: 'xsaber',
		icon: 'file:Xsaber.svg',
		group: ['transform'],
		version: 1,
		subtitle:
			'={{$parameter["scope"] + " · " + $parameter["outputFormat"].toUpperCase() + ($parameter["enableOcr"] ? " + OCR" : "")}}',
		description:
			'Pull and decrypt xSaber handwritten notes from Nextcloud (single pages, whole documents, or entire folders) as PDF, PNG, or SBA with linked files and optional AI Vision OCR',
		defaults: {
			name: 'xSaber',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'xsaberApi',
				required: true,
				testedBy: 'xsaberApiConnectionTest',
			},
			{
				name: 'xsaberOcrApi',
				required: true,
				displayOptions: {
					show: {
						enableOcr: [true],
					},
				},
			},
		],
		properties: [
			{
				displayName: 'Scope',
				name: 'scope',
				type: 'options',
				noDataExpression: true,
				default: 'document',
				options: [
					{
						name: 'Single Page',
						value: 'page',
						description: 'Export a single page from one xSaber note',
					},
					{
						name: 'Whole Document',
						value: 'document',
						description: 'Export an entire xSaber note document (or selected pages)',
					},
					{
						name: 'Folder (All Documents)',
						value: 'folder',
						description: 'Export all xSaber documents in a Nextcloud folder',
					},
				],
			},
			{
				displayName: 'Note',
				name: 'notePath',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				required: true,
				description: 'The xSaber note to pull and decrypt from Nextcloud',
				displayOptions: {
					show: {
						scope: ['page', 'document'],
					},
				},
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						placeholder: 'Select an xSaber note...',
						typeOptions: {
							searchListMethod: 'listNotes',
							searchable: true,
						},
					},
					{
						displayName: 'By Path',
						name: 'path',
						type: 'string',
						placeholder: '/Folder/MyNote or /Folder/MyNote.sbn2',
					},
				],
			},
			{
				displayName: 'Folder',
				name: 'folderPath',
				type: 'resourceLocator',
				default: { mode: 'list', value: '/' },
				required: true,
				description: 'The xSaber folder whose documents should be exported',
				displayOptions: {
					show: {
						scope: ['folder'],
					},
				},
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						placeholder: 'Select a folder...',
						typeOptions: {
							searchListMethod: 'listFolders',
							searchable: true,
						},
					},
					{
						displayName: 'By Path',
						name: 'path',
						type: 'string',
						placeholder: '/ or /School/Math',
					},
				],
			},
			{
				displayName: 'Page Number',
				name: 'pageNumber',
				type: 'number',
				typeOptions: {
					minValue: 1,
					numberPrecision: 0,
				},
				default: 1,
				required: true,
				description: '1-based page number to export',
				displayOptions: {
					show: {
						scope: ['page'],
					},
				},
			},
			{
				displayName: 'Page Range',
				name: 'pageRange',
				type: 'string',
				default: '',
				placeholder: 'e.g. 1, 3-5 (leave empty for all pages)',
				description: 'Optional 1-based page selection. Leave empty to export all pages.',
				displayOptions: {
					show: {
						scope: ['document'],
					},
				},
			},
			{
				displayName: 'Output Format',
				name: 'outputFormat',
				type: 'options',
				default: 'pdf',
				options: [
					{
						name: 'PDF (.pdf)',
						value: 'pdf',
					},
					{
						name: 'PNG (.png, one item per page)',
						value: 'png',
					},
					{
						name: 'SBA (.sba, Legacy Saber Archive)',
						value: 'sba',
					},
				],
				description: 'Format to export the decrypted note(s) in',
			},
			{
				displayName: 'Include Linked / Referenced Files',
				name: 'includeLinkedFiles',
				type: 'boolean',
				default: true,
				description:
					'Whether to also resolve and output files linked or referenced inside the note(s)',
			},
			{
				displayName: 'Linked Files Output',
				name: 'linkedFilesMode',
				type: 'options',
				default: 'sameFormat',
				displayOptions: {
					show: {
						includeLinkedFiles: [true],
					},
				},
				options: [
					{
						name: 'Export Linked Notes in Selected Format',
						value: 'sameFormat',
						description: 'Render linked xSaber notes as PDF, PNG, or SBA',
					},
					{
						name: 'Original Linked File(s) Only',
						value: 'original',
						description: 'Extract the raw PDF/image attached in each linked note',
					},
					{
						name: 'Both Exported & Original File(s)',
						value: 'both',
						description: 'Output both the exported linked note and its raw embedded file',
					},
				],
			},
			{
				displayName: 'Convert Handwriting to Text (AI Vision OCR)',
				name: 'enableOcr',
				type: 'boolean',
				default: false,
				description:
					'When enabled, connects an OpenAI-compatible Vision AI model to transcribe handwritten notes into computer text',
			},
			{
				displayName: 'Vision Model',
				name: 'ocrModel',
				type: 'string',
				default: 'gpt-4o-mini',
				required: true,
				placeholder: 'gpt-4o, gpt-4o-mini, qwen2.5vl, llava',
				description:
					'Model name exposed by your OpenAI-compatible Vision API credential',
				displayOptions: {
					show: {
						enableOcr: [true],
					},
				},
			},
			{
				displayName: 'OCR Selection',
				name: 'ocrTarget',
				type: 'options',
				default: 'all',
				description:
					'Choose whether to convert all exported pages/documents or only selected ones',
				displayOptions: {
					show: {
						enableOcr: [true],
					},
				},
				options: [
					{
						name: 'All Exported Pages / Documents',
						value: 'all',
					},
					{
						name: 'Only Selected Pages',
						value: 'selectedPages',
					},
					{
						name: 'Only Selected Documents',
						value: 'selectedDocuments',
					},
				],
			},
			{
				displayName: 'OCR Page Selection',
				name: 'ocrPageRange',
				type: 'string',
				default: '',
				placeholder: 'e.g. 1, 3-5',
				description:
					'1-based page numbers/ranges to send to the Vision model for handwriting conversion',
				displayOptions: {
					show: {
						enableOcr: [true],
						ocrTarget: ['selectedPages'],
					},
				},
			},
			{
				displayName: 'OCR Document Filter',
				name: 'ocrDocumentFilter',
				type: 'string',
				default: '',
				placeholder: 'e.g. Lecture1, /School/*, notes.sbn2',
				description:
					'Comma-separated document names, paths, or * wildcards to convert with Vision OCR',
				displayOptions: {
					show: {
						enableOcr: [true],
						ocrTarget: ['selectedDocuments'],
					},
				},
			},
			{
				displayName: 'OCR Prompt',
				name: 'ocrPrompt',
				type: 'string',
				typeOptions: {
					rows: 4,
				},
				default: DEFAULT_OCR_PROMPT,
				description: 'Instruction sent alongside each page image to the Vision model',
				displayOptions: {
					show: {
						enableOcr: [true],
					},
				},
			},
			{
				displayName: 'Image Detail',
				name: 'ocrDetail',
				type: 'options',
				default: 'high',
				options: [
					{ name: 'High', value: 'high' },
					{ name: 'Auto', value: 'auto' },
					{ name: 'Low', value: 'low' },
				],
				displayOptions: {
					show: {
						enableOcr: [true],
					},
				},
			},
			{
				displayName: 'Additional Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Binary Property Name',
						name: 'binaryPropertyName',
						type: 'string',
						default: 'data',
						description: 'Name of the binary property that receives the exported file',
					},
					{
						displayName: 'Include Archived Notes (Folder Scope)',
						name: 'includeArchived',
						type: 'boolean',
						default: false,
						description: 'Whether to include notes inside xSaber "Archived" folders',
					},
					{
						displayName: 'Include Linked Folder Notes Directly (Folder Scope)',
						name: 'includeLinkedFolderNotes',
						type: 'boolean',
						default: false,
						description:
							'Whether to also list notes inside "Linked" folders as standalone folder items',
					},
					{
						displayName: 'Include OCR Text as .md Binary File',
						name: 'includeOcrTextFile',
						type: 'boolean',
						default: false,
						description:
							'When OCR is enabled, also attach the transcribed text as a Markdown binary property ("ocrText")',
					},
					{
						displayName: 'Include Subfolders (Folder Scope)',
						name: 'includeSubfolders',
						type: 'boolean',
						default: true,
						description: 'Whether to recursively include notes from subfolders',
					},
					{
						displayName: 'OCR Linked Notes',
						name: 'ocrLinkedFiles',
						type: 'boolean',
						default: true,
						description:
							'Whether to also run Vision OCR on linked xSaber notes when OCR is enabled',
					},
					{
						displayName: 'OCR Max Tokens',
						name: 'ocrMaxTokens',
						type: 'number',
						typeOptions: { minValue: 0, numberPrecision: 0 },
						default: 0,
						description: 'Maximum completion tokens for OCR (0 = model default)',
					},
					{
						displayName: 'OCR Temperature',
						name: 'ocrTemperature',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 2, numberStepSize: 0.1 },
						default: 0,
					},
					{
						displayName: 'PNG Max Resolution (Longest Side, px)',
						name: 'pngMaxPixels',
						type: 'number',
						typeOptions: { minValue: 256, maxValue: 8192, numberPrecision: 0 },
						default: 4096,
					},
					{
						displayName: 'Show Page Indicators',
						name: 'showPageIndicators',
						type: 'boolean',
						default: false,
						description: 'Whether to draw "1 / N" in the bottom-right corner of pages',
					},
					{
						displayName: 'Skip Blank Pages for OCR',
						name: 'ocrSkipBlankPages',
						type: 'boolean',
						default: true,
						description:
							'Skip pages that have no strokes, images, or typed text when running OCR',
					},
					{
						displayName: 'Skip Empty Trailing Page',
						name: 'skipEmptyTrailingPage',
						type: 'boolean',
						default: false,
						description:
							'Omit an empty final page when exporting a whole document or folder',
					},
				],
			},
		],
	};

	methods = {
		credentialTest: {
			async xsaberApiConnectionTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted<ICredentialDataDecryptedObject>,
			): Promise<INodeCredentialTestResult> {
				const data = credential.data as unknown as XsaberApiCredentials;
				if (!data?.nextcloudUrl || !data?.username || !data?.password || !data?.encryptionPassword) {
					return {
						status: 'Error',
						message: 'Nextcloud URL, username, password, and xSaber encryption password are required.',
					};
				}
				try {
					const client = new SaberClient(toDavCred(data), data.encryptionPassword);
					await client.authenticate();
					return {
						status: 'OK',
						message: 'Connected to Nextcloud WebDAV and verified xSaber encryption password.',
					};
				} catch (err) {
					return {
						status: 'Error',
						message: (err as Error).message,
					};
				}
			},
		},
		listSearch: {
			async listNotes(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const cred = (await this.getCredentials('xsaberApi')) as unknown as XsaberApiCredentials;
				const client = new SaberClient(toDavCred(cred), cred.encryptionPassword);
				const notes = await client.listNotes({
					folderPath: '/',
					recursive: true,
					includeArchived: true,
					includeLinked: false,
				});
				const q = (filter ?? '').trim().toLowerCase();
				const filtered = q
					? notes.filter(
							(n) =>
								n.notePath.toLowerCase().includes(q) ||
								n.name.toLowerCase().includes(q),
						)
					: notes;
				return {
					results: filtered.map((n) => ({
						name: n.notePath,
						value: n.localPath,
						description: n.extension,
					})),
				};
			},
			async listFolders(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const cred = (await this.getCredentials('xsaberApi')) as unknown as XsaberApiCredentials;
				const client = new SaberClient(toDavCred(cred), cred.encryptionPassword);
				const folders = await client.listFolders({
					includeArchived: true,
					includeLinked: false,
				});
				const q = (filter ?? '').trim().toLowerCase();
				const filtered = q ? folders.filter((f) => f.toLowerCase().includes(q)) : folders;
				return {
					results: filtered.map((f) => ({
						name: f,
						value: f,
					})),
				};
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const clientCache = new Map<string, SaberClient>();

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const xsaberCred = (await this.getCredentials(
					'xsaberApi',
					itemIndex,
				)) as unknown as XsaberApiCredentials;
				const cacheKey = `${xsaberCred.nextcloudUrl}\0${xsaberCred.username}\0${xsaberCred.password}\0${xsaberCred.encryptionPassword}`;
				let client = clientCache.get(cacheKey);
				if (!client) {
					client = new SaberClient(toDavCred(xsaberCred), xsaberCred.encryptionPassword);
					clientCache.set(cacheKey, client);
				}

				const scope = this.getNodeParameter('scope', itemIndex) as Scope;
				const outputFormat = this.getNodeParameter('outputFormat', itemIndex) as OutputFormat;
				const includeLinkedFiles = this.getNodeParameter(
					'includeLinkedFiles',
					itemIndex,
					true,
				) as boolean;
				const linkedFilesMode = includeLinkedFiles
					? (this.getNodeParameter('linkedFilesMode', itemIndex, 'sameFormat') as LinkedFilesMode)
					: 'sameFormat';

				const enableOcr = this.getNodeParameter('enableOcr', itemIndex, false) as boolean;
				const options = this.getNodeParameter('options', itemIndex, {}) as IDataObject;

				const binaryPropertyName =
					typeof options.binaryPropertyName === 'string' && options.binaryPropertyName.trim()
						? options.binaryPropertyName.trim()
						: 'data';
				const includeSubfolders = options.includeSubfolders !== false;
				const includeArchived = Boolean(options.includeArchived);
				const includeLinkedFolderNotes = Boolean(options.includeLinkedFolderNotes);
				const skipEmptyTrailingPage = Boolean(options.skipEmptyTrailingPage);
				const showPageIndicators = Boolean(options.showPageIndicators);
				const pngMaxPixels =
					typeof options.pngMaxPixels === 'number' && options.pngMaxPixels > 0
						? options.pngMaxPixels
						: 4096;
				const includeOcrTextFile = Boolean(options.includeOcrTextFile);
				const ocrLinkedFiles = options.ocrLinkedFiles !== false;
				const ocrSkipBlankPages = options.ocrSkipBlankPages !== false;
				const ocrTemperature =
					typeof options.ocrTemperature === 'number' ? options.ocrTemperature : 0;
				const ocrMaxTokens =
					typeof options.ocrMaxTokens === 'number' && options.ocrMaxTokens > 0
						? options.ocrMaxTokens
						: undefined;

				let ocrCred: XsaberOcrCredentials | undefined;
				let ocrModel = '';
				let ocrTarget: OcrTarget = 'all';
				let ocrPageRange = '';
				let ocrDocumentFilter = '';
				let ocrPrompt = DEFAULT_OCR_PROMPT;
				let ocrDetail: 'high' | 'auto' | 'low' = 'high';

				if (enableOcr) {
					ocrCred = (await this.getCredentials(
						'xsaberOcrApi',
						itemIndex,
					)) as unknown as XsaberOcrCredentials;
					ocrModel = (this.getNodeParameter('ocrModel', itemIndex) as string).trim();
					if (!ocrModel) {
						throw new NodeOperationError(
							this.getNode(),
							'Vision Model is required when "Convert Handwriting to Text (AI Vision OCR)" is enabled.',
							{ itemIndex },
						);
					}
					ocrTarget = this.getNodeParameter('ocrTarget', itemIndex, 'all') as OcrTarget;
					if (ocrTarget === 'selectedPages') {
						ocrPageRange = this.getNodeParameter('ocrPageRange', itemIndex, '') as string;
					} else if (ocrTarget === 'selectedDocuments') {
						ocrDocumentFilter = this.getNodeParameter(
							'ocrDocumentFilter',
							itemIndex,
							'',
						) as string;
					}
					ocrPrompt =
						(this.getNodeParameter('ocrPrompt', itemIndex, DEFAULT_OCR_PROMPT) as string) ||
						DEFAULT_OCR_PROMPT;
					ocrDetail = this.getNodeParameter('ocrDetail', itemIndex, 'high') as
						| 'high'
						| 'auto'
						| 'low';
				}

				const shouldOcrNote = (entry: RemoteNoteIndexEntry, isLinked: boolean): boolean => {
					if (!enableOcr) return false;
					if (isLinked && !ocrLinkedFiles) return false;
					if (ocrTarget === 'selectedDocuments') {
						return matchesDocumentFilter(entry, ocrDocumentFilter);
					}
					return true;
				};

				const selectedOcrPageSet = (totalPages: number): Set<number> | null => {
					if (!enableOcr) return new Set();
					if (ocrTarget !== 'selectedPages') return null; // null means all pages
					if (!ocrPageRange.trim()) return null;
					const validIndices: number[] = [];
					const requested = ocrPageRange.split(',');
					for (const part of requested) {
						const token = part.trim();
						if (!token) continue;
						const rm = /^(\d+)\s*-\s*(\d+)$/.exec(token);
						if (rm) {
							const a = Math.max(1, Number(rm[1]));
							const b = Math.min(totalPages, Number(rm[2]));
							for (let p = a; p <= b; p++) validIndices.push(p - 1);
						} else if (/^\d+$/.test(token)) {
							const p = Number(token);
							if (p >= 1 && p <= totalPages) validIndices.push(p - 1);
						} else {
							// Let parsePageSelection throw a clear syntax error
							parsePageSelection(token, totalPages);
						}
					}
					return new Set(validIndices);
				};

				const exportOneLoadedNote = async (
					loaded: LoadedNote,
					pageIndices: number[],
					extraMeta: IDataObject,
					isLinked: boolean,
					linkedSummary: IDataObject[],
				) => {
					const pages = allPages(loaded.note);
					const totalPages = pages.length;
					const noteOcrAllowed = shouldOcrNote(loaded.entry, isLinked);
					const ocrPageSet = noteOcrAllowed ? selectedOcrPageSet(totalPages) : new Set<number>();

					const pngCache = new Map<number, { png: Buffer; width: number; height: number }>();
					const getPng = (pIdx: number, maxPx: number) => {
						const existing = pngCache.get(pIdx);
						if (existing && (outputFormat !== 'png' || existing.width >= Math.min(maxPx, pages[pIdx].width))) {
							return existing;
						}
						const rendered = renderPagePng(loaded.note, pIdx, {
							assets: loaded.assets,
							externalPdfs: loaded.externalPdfs,
							showPageIndicator: showPageIndicators,
							maxPixels: maxPx,
						});
						pngCache.set(pIdx, rendered);
						return rendered;
					};

					const ocrResults = new Map<number, { text: string; skipped: boolean }>();
					if (noteOcrAllowed && ocrCred) {
						for (const pIdx of pageIndices) {
							if (ocrPageSet !== null && !ocrPageSet.has(pIdx)) continue;
							const page = pages[pIdx];
							if (ocrSkipBlankPages && isPageEmpty(page)) {
								ocrResults.set(pIdx, { text: '', skipped: true });
								continue;
							}
							const rendered = getPng(
								pIdx,
								outputFormat === 'png' ? pngMaxPixels : Math.min(pngMaxPixels, 2048),
							);
							const text = await recognizeHandwriting(rendered.png, {
								baseUrl: ocrCred.baseUrl,
								apiKey: ocrCred.apiKey ?? '',
								organization: ocrCred.organization,
								model: ocrModel,
								prompt: ocrPrompt,
								detail: ocrDetail,
								temperature: ocrTemperature,
								maxTokens: ocrMaxTokens,
							});
							ocrResults.set(pIdx, { text, skipped: false });
						}
					}

					const baseMeta: IDataObject = {
						notePath: loaded.entry.notePath,
						localPath: loaded.entry.localPath,
						folder: loaded.entry.folder,
						name: loaded.entry.name,
						totalPages,
						lastModified: loaded.entry.lastModified?.toISOString() ?? null,
						linkedFiles: linkedSummary,
						...extraMeta,
					};

					if (outputFormat === 'png') {
						for (const pIdx of pageIndices) {
							const rendered = getPng(pIdx, pngMaxPixels);
							const fileName =
								pageIndices.length === 1 && scope === 'page'
									? `${loaded.entry.name}_page_${pIdx + 1}.png`
									: `${loaded.entry.name}_page_${pIdx + 1}.png`;
							const binary: Record<string, IBinaryData> = {
								[binaryPropertyName]: await this.helpers.prepareBinaryData(
									rendered.png,
									fileName,
									'image/png',
								),
							};

							const ocrEntry = ocrResults.get(pIdx);
							const json: IDataObject = {
								...baseMeta,
								format: 'png',
								page: pIdx + 1,
								width: rendered.width,
								height: rendered.height,
							};
							if (enableOcr) {
								json.text = ocrEntry?.text ?? '';
								json.ocr = {
									performed: Boolean(ocrEntry && !ocrEntry.skipped),
									skipped: ocrEntry?.skipped ?? false,
									model: ocrModel,
									page: pIdx + 1,
									text: ocrEntry?.text ?? '',
								};
								if (includeOcrTextFile && ocrEntry?.text) {
									binary.ocrText = await this.helpers.prepareBinaryData(
										Buffer.from(ocrEntry.text, 'utf8'),
										`${loaded.entry.name}_page_${pIdx + 1}.md`,
										'text/markdown',
									);
								}
							}
							returnData.push({ json, binary, pairedItem: { item: itemIndex } });
						}
						return;
					}

					let outBuffer: Buffer;
					let mime: string;
					let fileName: string;

					if (outputFormat === 'pdf') {
						outBuffer = await exportNoteToPdf(loaded.note, {
							assets: loaded.assets,
							externalPdfs: loaded.externalPdfs,
							pageIndices,
							showPageIndicator: showPageIndicators,
							title: loaded.entry.name,
						});
						mime = 'application/pdf';
						fileName =
							scope === 'page' && pageIndices.length === 1 && !isLinked
								? `${loaded.entry.name}_page_${pageIndices[0] + 1}.pdf`
								: `${loaded.entry.name}.pdf`;
					} else {
						outBuffer = exportNoteToSba(loaded.note, {
							assets: loaded.assets,
							externalPdfs: loaded.externalPdfs,
							pageIndices,
						});
						mime = 'application/zip';
						fileName =
							scope === 'page' && pageIndices.length === 1 && !isLinked
								? `${loaded.entry.name}_page_${pageIndices[0] + 1}.sba`
								: `${loaded.entry.name}.sba`;
					}

					const binary: Record<string, IBinaryData> = {
						[binaryPropertyName]: await this.helpers.prepareBinaryData(
							outBuffer,
							fileName,
							mime,
						),
					};

					const json: IDataObject = {
						...baseMeta,
						format: outputFormat,
						pagesExported: pageIndices.map((i) => i + 1),
					};

					if (enableOcr) {
						const ocrPages = pageIndices
							.filter((pIdx) => ocrResults.has(pIdx))
							.map((pIdx) => {
								const r = ocrResults.get(pIdx)!;
								return {
									page: pIdx + 1,
									text: r.text,
									skipped: r.skipped,
								};
							});
						const nonEmptyPages = ocrPages.filter((p) => p.text.length > 0);
						const combinedText = nonEmptyPages
							.map((p) =>
								ocrPages.length > 1 ? `## Page ${p.page}\n\n${p.text}` : p.text,
							)
							.join('\n\n---\n\n');

						json.text = combinedText;
						json.ocr = {
							performed: ocrPages.some((p) => !p.skipped),
							model: ocrModel,
							pages: ocrPages,
						};
						if (includeOcrTextFile && combinedText) {
							binary.ocrText = await this.helpers.prepareBinaryData(
								Buffer.from(combinedText, 'utf8'),
								`${loaded.entry.name}.md`,
								'text/markdown',
							);
						}
					}

					returnData.push({ json, binary, pairedItem: { item: itemIndex } });
				};

				// 1. Resolve primary target note(s)
				const targets: Array<{ loaded: LoadedNote; pageIndices: number[] }> = [];

				if (scope === 'page') {
					const notePath = getResourceLocatorValue(this.getNodeParameter('notePath', itemIndex));
					if (!notePath) {
						throw new NodeOperationError(this.getNode(), 'Note path is required.', { itemIndex });
					}
					const loaded = await client.loadNote(notePath);
					const total = allPages(loaded.note).length;
					const pageNumber = this.getNodeParameter('pageNumber', itemIndex) as number;
					if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > total) {
						throw new NodeOperationError(
							this.getNode(),
							`Page ${pageNumber} does not exist in "${loaded.entry.notePath}" (total pages: ${total}).`,
							{ itemIndex },
						);
					}
					targets.push({ loaded, pageIndices: [pageNumber - 1] });
				} else if (scope === 'document') {
					const notePath = getResourceLocatorValue(this.getNodeParameter('notePath', itemIndex));
					if (!notePath) {
						throw new NodeOperationError(this.getNode(), 'Note path is required.', { itemIndex });
					}
					const loaded = await client.loadNote(notePath);
					const total = allPages(loaded.note).length;
					const pageRange = this.getNodeParameter('pageRange', itemIndex, '') as string;
					const pageIndices = pageRange.trim()
						? parsePageSelection(pageRange, total)
						: resolveExportPageIndices(loaded.note, { skipEmptyTrailingPage });
					targets.push({ loaded, pageIndices });
				} else {
					const rawFolder = getResourceLocatorValue(
						this.getNodeParameter('folderPath', itemIndex),
					);
					const folderPath = normalizeFolderPath(rawFolder);
					const entries = await client.listNotes({
						folderPath,
						recursive: includeSubfolders,
						includeArchived,
						includeLinked: includeLinkedFolderNotes,
					});
					for (const entry of entries) {
						const loaded = await client.loadNote(entry);
						const pageIndices = resolveExportPageIndices(loaded.note, {
							skipEmptyTrailingPage,
						});
						targets.push({ loaded, pageIndices });
					}
				}

				// 2. Export primary target(s) and their linked/referenced files
				const emittedLinkedKeys = new Set<string>();

				for (const target of targets) {
					const linkedItems = includeLinkedFiles
						? await client.resolveLinkedFiles(target.loaded, target.pageIndices)
						: [];

					const linkedSummary: IDataObject[] = linkedItems.map((li) => ({
						kind: li.ref.kind,
						targetPath: li.ref.targetPath,
						displayName: li.ref.displayName,
						page: li.ref.pageIndex + 1,
						resolved: Boolean(li.loadedNote || li.rawFiles.length > 0),
					}));

					await exportOneLoadedNote(
						target.loaded,
						target.pageIndices,
						{ isLinked: false },
						false,
						linkedSummary,
					);

					if (!includeLinkedFiles) continue;

					for (const linked of linkedItems) {
						if (linked.ref.kind === 'externalPdf') {
							for (const raw of linked.rawFiles) {
								const key = `raw:${linked.ref.targetPath}`;
								if (emittedLinkedKeys.has(key)) continue;
								emittedLinkedKeys.add(key);
								const binary: Record<string, IBinaryData> = {
									[binaryPropertyName]: await this.helpers.prepareBinaryData(
										raw.data,
										raw.displayName,
										raw.mime,
									),
								};
								returnData.push({
									json: {
										name: raw.displayName,
										targetPath: linked.ref.targetPath,
										format: raw.extension,
										isLinked: true,
										linkKind: linked.ref.kind,
										linkedFrom: linked.linkedFrom,
										linkName: linked.ref.displayName,
										pageInParent: linked.ref.pageIndex + 1,
									},
									binary,
									pairedItem: { item: itemIndex },
								});
							}
							continue;
						}

						if (!linked.loadedNote) continue;

						const shouldEmitExported =
							linkedFilesMode === 'sameFormat' ||
							linkedFilesMode === 'both' ||
							(linkedFilesMode === 'original' && linked.rawFiles.length === 0);

						const shouldEmitOriginal =
							linkedFilesMode === 'original' || linkedFilesMode === 'both';

						if (shouldEmitExported) {
							const key = `note:${linked.loadedNote.entry.notePath}:${outputFormat}`;
							if (!emittedLinkedKeys.has(key)) {
								emittedLinkedKeys.add(key);
								const linkedIndices = resolveExportPageIndices(linked.loadedNote.note, {
									skipEmptyTrailingPage,
								});
								await exportOneLoadedNote(
									linked.loadedNote,
									linkedIndices,
									{
										isLinked: true,
										linkKind: linked.ref.kind,
										linkedFrom: linked.linkedFrom,
										linkName: linked.ref.displayName,
										pageInParent: linked.ref.pageIndex + 1,
									},
									true,
									[],
								);
							}
						}

						if (shouldEmitOriginal) {
							for (const raw of linked.rawFiles) {
								const key = `orig:${linked.loadedNote.entry.notePath}:${raw.displayName}`;
								if (emittedLinkedKeys.has(key)) continue;
								emittedLinkedKeys.add(key);
								const binary: Record<string, IBinaryData> = {
									[binaryPropertyName]: await this.helpers.prepareBinaryData(
										raw.data,
										raw.displayName,
										raw.mime,
									),
								};
								returnData.push({
									json: {
										name: raw.displayName,
										notePath: linked.loadedNote.entry.notePath,
										format: raw.extension,
										isLinked: true,
										isOriginalLinkedFile: true,
										linkKind: linked.ref.kind,
										linkedFrom: linked.linkedFrom,
										linkName: linked.ref.displayName,
										pageInParent: linked.ref.pageIndex + 1,
									},
									binary,
									pairedItem: { item: itemIndex },
								});
							}
						}
					}
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: itemIndex },
					});
					continue;
				}
				if (error instanceof NodeOperationError) throw error;
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
			}
		}

		return [returnData];
	}
}
