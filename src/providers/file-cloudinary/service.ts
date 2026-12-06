import { createHash, randomUUID } from "crypto";
import { PassThrough, Readable } from "stream";
import { AbstractFileProviderService, MedusaError } from "@medusajs/framework/utils";
import type { FileTypes, Logger } from "@medusajs/framework/types";
import { v2 as cloudinary } from "cloudinary";
import type { UploadApiOptions, UploadApiResponse } from "cloudinary";

type InjectedDependencies = {
	logger: Logger;
};

export type CloudinaryFileProviderOptions = {
	apiKey: string;
	apiSecret: string;
	cloudName: string;
	/** Folder that every upload goes into. Defaults to the root of the media library. */
	folderName?: string;
	/** Serve files over HTTPS. Defaults to true. */
	secure?: boolean;
	/** How long a download URL for a private file stays valid, in seconds. Defaults to 3600. */
	downloadUrlTtl?: number;
	/**
	 * Name files after a hash of their content, so uploading the same file twice reuses one
	 * asset instead of creating a second. Identical files then share that asset, and deleting
	 * one deletes it for every record that uses it. Defaults to false.
	 */
	deduplicate?: boolean;
};

export type ResourceType = "image" | "video" | "raw";
export type DeliveryType = "upload" | "authenticated";

/** Where a file lives in Cloudinary. Encoded into the file key Medusa stores. */
export type CloudinaryLocation = {
	resourceType: ResourceType;
	deliveryType: DeliveryType;
	publicId: string;
	/** Image and video format, e.g. `jpg`. Raw files keep their extension in the public ID instead. */
	format?: string;
};

const DEFAULT_DOWNLOAD_URL_TTL = 3600;
const KEY_PATTERN = /^(image|video|raw)\/(upload|authenticated)\/(.+)$/;

/**
 * Medusa's upload routes send base64, but other code calling the File Module can pass
 * a binary (latin1) or UTF-8 string, which Medusa's own S3 provider also accepts.
 * Detect base64 by round-tripping; text types fall back to UTF-8, everything else to binary.
 */
export function decodeFileContent(content: string, mimeType?: string): Buffer {
	const decoded = Buffer.from(content, "base64");
	if (content.length > 0 && decoded.toString("base64") === content) {
		return decoded;
	}
	const isText =
		mimeType?.startsWith("text/") ||
		mimeType?.includes("csv") ||
		mimeType?.includes("json") ||
		mimeType?.includes("xml");
	return Buffer.from(content, isText ? "utf8" : "binary");
}

/** Cloudinary keeps images, video (and audio) and everything else in separate namespaces. */
export function resourceTypeFor(mimeType?: string): ResourceType {
	if (mimeType?.startsWith("image/")) return "image";
	if (mimeType?.startsWith("video/") || mimeType?.startsWith("audio/")) return "video";
	return "raw";
}

/** Lowercase, URL-safe name without its directory or extension. */
export function cleanFilename(filename: string): string {
	const base = filename.split(/[\\/]/).pop() ?? filename;
	return base
		.replace(/\.[^/.]+$/, "")
		.replace(/[^a-zA-Z0-9.\-_]/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
}

export function formatFileKey(location: CloudinaryLocation): string {
	const format = location.resourceType !== "raw" && location.format ? `.${location.format}` : "";
	return `${location.resourceType}/${location.deliveryType}/${location.publicId}${format}`;
}

/** The format Cloudinary will report for a filename: its extension, with `jpeg` as `jpg`. */
export function formatFromFilename(filename: string): string | undefined {
	const extension = /\.([^/.]+)$/.exec(filename)?.[1]?.toLowerCase();
	return extension === "jpeg" ? "jpg" : extension;
}

/**
 * Reads a file key back into a Cloudinary location. Keys written by 1.x of this
 * package carry no resource or delivery type: they were public images, and 1.1
 * stripped the folder name but left its slash (`/uuid_name`).
 */
export function parseFileKey(fileKey: string, folderName?: string): CloudinaryLocation {
	const match = KEY_PATTERN.exec(fileKey);
	if (match) {
		const resourceType = match[1] as ResourceType;
		const rest = match[3];
		const format = resourceType === "raw" ? undefined : /\.([^/.]+)$/.exec(rest)?.[1];
		return {
			resourceType,
			deliveryType: match[2] as DeliveryType,
			publicId: format ? rest.slice(0, -(format.length + 1)) : rest,
			format,
		};
	}
	const legacy = fileKey.replace(/\.[^/.]+$/, "");
	const publicId =
		folderName && legacy.startsWith("/") ? `${folderName}${legacy}` : legacy.replace(/^\/+/, "");
	return { resourceType: "image", deliveryType: "upload", publicId };
}

class CloudinaryFileProviderService extends AbstractFileProviderService {
	static identifier = "cloudinary";

	protected logger_: Logger;
	protected options_: CloudinaryFileProviderOptions;

	constructor({ logger }: InjectedDependencies, options: CloudinaryFileProviderOptions) {
		super();
		this.logger_ = logger;
		this.options_ = options;

		cloudinary.config({
			cloud_name: options.cloudName,
			api_key: options.apiKey,
			api_secret: options.apiSecret,
			secure: options.secure ?? true,
		});
	}

	static validateOptions(options: Record<string, unknown>) {
		if (!options.apiKey || !options.apiSecret || !options.cloudName) {
			throw new MedusaError(
				MedusaError.Types.INVALID_DATA,
				"API key, API secret or Cloud Name is required in the cloudinary provider's options."
			);
		}
	}

	async upload(file: FileTypes.ProviderUploadFileDTO): Promise<FileTypes.ProviderFileResultDTO> {
		if (!file?.filename) {
			throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided");
		}
		const content = decodeFileContent(file.content, file.mimeType);
		const location = this.locationFor(file.filename, file.mimeType, file.access, content);

		const result = await new Promise<UploadApiResponse>((resolve, reject) => {
			const stream = cloudinary.uploader.upload_stream(this.uploadOptions(location), (error, response) =>
				error || !response
					? reject(error ?? new Error("Cloudinary returned no upload result"))
					: resolve(response)
			);
			Readable.from(content).pipe(stream);
		});

		this.logger_.debug(`cloudinary: uploaded ${result.public_id}`);
		const stored = { ...location, format: result.format || location.format };
		return { url: this.publicUrl(stored, result.secure_url), key: formatFileKey(stored) };
	}

	async getUploadStream(fileData: FileTypes.ProviderUploadStreamDTO) {
		if (!fileData?.filename) {
			throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided");
		}
		// Content is not known up front, so a streamed upload is never deduplicated.
		const location = this.locationFor(fileData.filename, fileData.mimeType, fileData.access);
		const fileKey = formatFileKey(location);
		const url = this.publicUrl(location);
		const writeStream = new PassThrough();

		const promise = new Promise<FileTypes.ProviderFileResultDTO>((resolve, reject) => {
			const upload = cloudinary.uploader.upload_stream(this.uploadOptions(location), (error, response) =>
				error || !response
					? reject(error ?? new Error("Cloudinary returned no upload result"))
					: resolve({
							url: this.publicUrl(location, response.secure_url),
							key: formatFileKey({ ...location, format: response.format || location.format }),
						})
			);
			writeStream.pipe(upload);
		});

		return { writeStream, promise, url, fileKey };
	}

	async delete(
		files: FileTypes.ProviderDeleteFileDTO | FileTypes.ProviderDeleteFileDTO[]
	): Promise<void> {
		const list = Array.isArray(files) ? files : [files];
		await Promise.all(
			list.map(async ({ fileKey }) => {
				const location = parseFileKey(fileKey, this.options_.folderName);
				try {
					const result = await cloudinary.uploader.destroy(location.publicId, {
						resource_type: location.resourceType,
						type: location.deliveryType,
						invalidate: true,
					});
					if (result?.result !== "ok" && result?.result !== "not found") {
						this.logger_.warn(`cloudinary: could not delete ${fileKey}: ${result?.result}`);
					}
				} catch (error) {
					// Like Medusa's S3 provider: a failed delete is logged, not thrown, so it never
					// blocks deleting the record that owned the file.
					this.logger_.error(`cloudinary: failed to delete ${fileKey}: ${(error as Error)?.message ?? error}`);
				}
			})
		);
	}

	/**
	 * Cloudinary has no URL a browser can PUT a file to. Returning Medusa's own upload route
	 * (as Medusa's local provider does) makes the admin post the file to the server instead,
	 * which then calls `upload`. The admin's product import depends on this method existing.
	 */
	async getPresignedUploadUrl(
		fileData: FileTypes.ProviderGetPresignedUploadUrlDTO
	): Promise<FileTypes.ProviderFileResultDTO> {
		if (!fileData?.filename) {
			throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided");
		}
		return { url: "/admin/uploads", key: fileData.filename };
	}

	async getPresignedDownloadUrl(fileData: FileTypes.ProviderGetFileDTO): Promise<string> {
		return this.downloadUrl(parseFileKey(fileData.fileKey, this.options_.folderName));
	}

	async getAsBuffer(fileData: FileTypes.ProviderGetFileDTO): Promise<Buffer> {
		const response = await this.fetchFile(fileData.fileKey);
		return Buffer.from(await response.arrayBuffer());
	}

	async getDownloadStream(fileData: FileTypes.ProviderGetFileDTO): Promise<Readable> {
		const response = await this.fetchFile(fileData.fileKey);
		return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
	}

	/**
	 * Medusa treats a missing `access` as private, as its S3 provider does. Private files use
	 * Cloudinary's authenticated delivery type and are only reachable through signed URLs.
	 */
	protected locationFor(
		filename: string,
		mimeType: string | undefined,
		access: string | undefined,
		content?: Buffer
	): CloudinaryLocation {
		const resourceType = resourceTypeFor(mimeType);
		const name = cleanFilename(filename) || "file";
		const unique =
			this.options_.deduplicate && content
				? createHash("sha256").update(content).digest("hex").slice(0, 32)
				: randomUUID();
		// Raw files keep their extension in the public ID; images and video get theirs from the format.
		const extension = resourceType === "raw" ? (/\.[^/.]+$/.exec(filename)?.[0] ?? "").toLowerCase() : "";
		const folder = this.options_.folderName ? `${this.options_.folderName.replace(/^\/+|\/+$/g, "")}/` : "";
		return {
			resourceType,
			deliveryType: access === "public" ? "upload" : "authenticated",
			publicId: `${folder}${unique}_${name}${extension}`,
			format: resourceType === "raw" ? undefined : formatFromFilename(filename),
		};
	}

	protected uploadOptions(location: CloudinaryLocation): UploadApiOptions {
		return {
			public_id: location.publicId,
			resource_type: location.resourceType,
			type: location.deliveryType,
			// With deduplication on, an existing asset with this content-derived ID is reused as is.
			overwrite: false,
			unique_filename: false,
		};
	}

	/** The URL Medusa stores. For private files it is not reachable without signing. */
	protected publicUrl(location: CloudinaryLocation, secureUrl?: string): string {
		if (secureUrl) return secureUrl;
		return cloudinary.url(location.publicId, {
			resource_type: location.resourceType,
			type: location.deliveryType,
			format: location.format,
			secure: this.options_.secure ?? true,
		});
	}

	protected downloadUrl(location: CloudinaryLocation): string {
		if (location.deliveryType === "upload") {
			return cloudinary.url(location.publicId, {
				resource_type: location.resourceType,
				format: location.format,
				secure: this.options_.secure ?? true,
			});
		}
		const ttl = this.options_.downloadUrlTtl ?? DEFAULT_DOWNLOAD_URL_TTL;
		// private_download_url goes through Cloudinary's download API and expires, unlike a signed
		// delivery URL. Raw files have no separate format; theirs is part of the public ID.
		return cloudinary.utils.private_download_url(location.publicId, location.format ?? "", {
			resource_type: location.resourceType,
			type: location.deliveryType,
			expires_at: Math.floor(Date.now() / 1000) + ttl,
		});
	}

	protected async fetchFile(fileKey: string): Promise<Response> {
		if (!fileKey) {
			throw new MedusaError(MedusaError.Types.INVALID_DATA, "No fileKey provided");
		}
		const response = await fetch(this.downloadUrl(parseFileKey(fileKey, this.options_.folderName)));
		if (!response.ok || !response.body) {
			throw new MedusaError(
				response.status === 404 ? MedusaError.Types.NOT_FOUND : MedusaError.Types.UNEXPECTED_STATE,
				`Could not read ${fileKey} from Cloudinary (HTTP ${response.status})`
			);
		}
		return response;
	}
}

export default CloudinaryFileProviderService;
