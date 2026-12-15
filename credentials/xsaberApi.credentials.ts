import type { IAuthenticateGeneric, ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * Connection to the Nextcloud instance that hosts your xSaber notes,
 * plus the xSaber *encryption* password used to encrypt them.
 *
 * xSaber uses a dual-password system:
 *  - the Nextcloud password only guards the WebDAV connection
 *  - the encryption password is what actually protects the notes
 */
export class XsaberApi implements ICredentialType {
	name = 'xsaberApi';

	displayName = 'xSaber API';

	documentationUrl = 'https://github.com/Sergey842248/n8n-nodes-xsaber';

	properties: INodeProperties[] = [
		{
			displayName: 'Nextcloud URL',
			name: 'nextcloudUrl',
			type: 'string',
			default: 'https://cloud.example.com',
			required: true,
			placeholder: 'https://cloud.example.com',
			hint: 'Base URL of your Nextcloud instance, without any path.',
		},
		{
			displayName: 'Username or User ID',
			name: 'username',
			type: 'string',
			default: '',
			required: true,
		},
		{
			displayName: 'Password or App Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			hint: 'Your Nextcloud password, or (recommended) an app password created in Nextcloud → Settings → Security.',
		},
		{
			displayName: 'xSaber Encryption Password',
			name: 'encryptionPassword',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			hint: 'The encryption password you chose the first time you logged into xSaber. It is NOT your Nextcloud password. Without it the notes cannot be decrypted.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			auth: {
				username: '={{$credentials.username}}',
				password: '={{$credentials.password}}',
			},
		},
	};
}

// n8n's package loader resolves the exported constructor by the credential file's basename (`xsaberApi`).
export { XsaberApi as xsaberApi };