import { Writable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v2 as cloudinary } from "cloudinary";
import CloudinaryFileProviderService, {
	cleanFilename,
	decodeFileContent,
	formatFileKey,
	parseFileKey,
	resourceTypeFor,
} from "../src/providers/file-cloudinary/service";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
const options = { apiKey: "key", apiSecret: "secret", cloudName: "demo" };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);

type Captured = { options: Record<string, any>; data: Buffer };

/** Replaces Cloudinary's upload stream with one that records what was sent. */
function mockUploadStream(response: Record<string, unknown> = {}) {
	const calls: Captured[] = [];
	vi.spyOn(cloudinary.uploader, "upload_stream").mockImplementation(((uploadOptions: any, callback: any) => {
		const chunks: Buffer[] = [];
		return new Writable({
			write(chunk, _encoding, next) {
				chunks.push(Buffer.from(chunk));
				next();
			},
			final(done) {
				const data = Buffer.concat(chunks);
				calls.push({ options: uploadOptions, data });
				callback(undefined, {
					public_id: uploadOptions.public_id,
					format: "png",
					secure_url: `https://res.cloudinary.com/demo/${uploadOptions.resource_type}/${uploadOptions.type}/${uploadOptions.public_id}.png`,
					...response,
				});
				done();
			},
		});
	}) as any);
	return calls;
}

describe("helpers", () => {
	it("decodes base64 content, as Medusa's upload routes send", () => {
		expect(decodeFileContent(png.toString("base64"), "image/png")).toEqual(png);
	});

	it("decodes binary-string content from other callers without corrupting bytes over 127", () => {
		expect(decodeFileContent(png.toString("binary"), "image/png")).toEqual(png);
	});

	it("decodes text content as UTF-8", () => {
		expect(decodeFileContent("naïve,€", "text/csv").toString("utf8")).toBe("naïve,€");
	});

	it("maps MIME types to Cloudinary resource types", () => {
		expect(resourceTypeFor("image/jpeg")).toBe("image");
		expect(resourceTypeFor("video/mp4")).toBe("video");
		expect(resourceTypeFor("audio/mpeg")).toBe("video");
		expect(resourceTypeFor("text/csv")).toBe("raw");
		expect(resourceTypeFor(undefined)).toBe("raw");
	});

	it("cleans file names", () => {
		expect(cleanFilename("uploads/My Photo (1).JPG")).toBe("my_photo_1");
	});

	it("round-trips file keys, keeping the image format", () => {
		const location = { resourceType: "image", deliveryType: "authenticated", publicId: "medusa/abc_photo", format: "jpg" } as const;
		expect(formatFileKey(location)).toBe("image/authenticated/medusa/abc_photo.jpg");
		expect(parseFileKey("image/authenticated/medusa/abc_photo.jpg")).toEqual(location);
	});

	it("keeps a raw file's extension in its public ID", () => {
		expect(parseFileKey("raw/authenticated/exports/abc_products.csv")).toEqual({
			resourceType: "raw",
			deliveryType: "authenticated",
			publicId: "exports/abc_products.csv",
			format: undefined,
		});
	});

	it("reads keys written by 1.x", () => {
		// 1.1 stripped the folder name but kept its slash.
		expect(parseFileKey("/abc_photo", "medusa")).toEqual({
			resourceType: "image",
			deliveryType: "upload",
			publicId: "medusa/abc_photo",
		});
		expect(parseFileKey("abc_photo")).toMatchObject({ publicId: "abc_photo", deliveryType: "upload" });
	});
});

describe("CloudinaryFileProviderService", () => {
	let service: CloudinaryFileProviderService;

	beforeEach(() => {
		service = new CloudinaryFileProviderService({ logger }, { ...options, folderName: "medusa" });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("rejects missing credentials", () => {
		expect(() => CloudinaryFileProviderService.validateOptions({ apiKey: "k" })).toThrow(/required/);
	});

	it("uploads public files to the upload delivery type with the decoded bytes", async () => {
		const calls = mockUploadStream();
		const result = await service.upload({
			filename: "Shoe.png",
			mimeType: "image/png",
			content: png.toString("base64"),
			access: "public",
		});

		expect(calls[0].data).toEqual(png);
		expect(calls[0].options).toMatchObject({ resource_type: "image", type: "upload", overwrite: false });
		expect(calls[0].options.public_id).toMatch(/^medusa\/[0-9a-f-]{36}_shoe$/);
		expect(result.key).toBe(`image/upload/${calls[0].options.public_id}.png`);
		expect(result.url).toMatch(/^https:\/\//);
	});

	it("treats a missing access level as private", async () => {
		const calls = mockUploadStream();
		const result = await service.upload({ filename: "report.csv", mimeType: "text/csv", content: "a,b\n1,2" });

		expect(calls[0].options).toMatchObject({ resource_type: "raw", type: "authenticated" });
		expect(calls[0].options.public_id).toMatch(/_report\.csv$/);
		expect(result.key).toMatch(/^raw\/authenticated\/medusa\/.+_report\.csv$/);
	});

	it("reuses one public ID for identical content when deduplicate is on", async () => {
		const deduping = new CloudinaryFileProviderService({ logger }, { ...options, deduplicate: true });
		const calls = mockUploadStream();
		const file = { filename: "a.png", mimeType: "image/png", content: png.toString("base64"), access: "public" as const };
		await deduping.upload(file);
		await deduping.upload(file);

		expect(calls[0].options.public_id).toBe(calls[1].options.public_id);
	});

	it("streams uploads and reports the final key", async () => {
		const calls = mockUploadStream({ format: "csv" });
		const { writeStream, promise, fileKey } = await service.getUploadStream({
			filename: "export.csv",
			mimeType: "text/csv",
			access: "private",
		});
		writeStream.end("id,title\n1,Shoe\n");
		const result = await promise;

		expect(calls[0].data.toString()).toBe("id,title\n1,Shoe\n");
		expect(result.key).toBe(fileKey);
		expect(fileKey).toMatch(/^raw\/authenticated\/medusa\/.+_export\.csv$/);
	});

	it("deletes one file or many, with the right resource and delivery type", async () => {
		const destroy = vi.spyOn(cloudinary.uploader, "destroy").mockResolvedValue({ result: "ok" } as any);
		await service.delete({ fileKey: "video/upload/medusa/abc_clip.mp4" });
		await service.delete([
			{ fileKey: "image/authenticated/medusa/def_photo.jpg" },
			{ fileKey: "/legacy_photo" },
		]);

		expect(destroy).toHaveBeenCalledWith("medusa/abc_clip", { resource_type: "video", type: "upload", invalidate: true });
		expect(destroy).toHaveBeenCalledWith("medusa/def_photo", { resource_type: "image", type: "authenticated", invalidate: true });
		expect(destroy).toHaveBeenCalledWith("medusa/legacy_photo", { resource_type: "image", type: "upload", invalidate: true });
	});

	it("logs a failed delete instead of throwing", async () => {
		vi.spyOn(cloudinary.uploader, "destroy").mockRejectedValue(new Error("network down"));
		await expect(service.delete({ fileKey: "image/upload/medusa/x.jpg" })).resolves.toBeUndefined();
		expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("network down"));
	});

	it("returns a plain URL for public files and an expiring signed one for private files", async () => {
		const publicUrl = await service.getPresignedDownloadUrl({ fileKey: "image/upload/medusa/abc_photo.jpg" });
		// The SDK may add a version segment and an analytics query parameter.
		expect(publicUrl).toMatch(/^https:\/\/res\.cloudinary\.com\/demo\/image\/upload\/(v\d+\/)?medusa\/abc_photo\.jpg(\?|$)/);
		expect(publicUrl).not.toContain("signature");

		const privateUrl = new URL(await service.getPresignedDownloadUrl({ fileKey: "image/authenticated/medusa/abc_photo.jpg" }));
		expect(privateUrl.origin + privateUrl.pathname).toBe("https://api.cloudinary.com/v1_1/demo/image/download");
		expect(privateUrl.searchParams.get("public_id")).toBe("medusa/abc_photo");
		expect(privateUrl.searchParams.get("format")).toBe("jpg");
		expect(privateUrl.searchParams.get("type")).toBe("authenticated");
		expect(Number(privateUrl.searchParams.get("expires_at"))).toBeGreaterThan(Date.now() / 1000);
		expect(privateUrl.searchParams.get("signature")).toBeTruthy();
	});

	it("points presigned uploads at Medusa's own upload route, so the admin product import works", async () => {
		await expect(service.getPresignedUploadUrl({ filename: "products.csv", mimeType: "text/csv" })).resolves.toEqual({
			url: "/admin/uploads",
			key: "products.csv",
		});
	});

	it("reads files and fails clearly when Cloudinary has no file", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(png, { status: 200 })));
		expect(await service.getAsBuffer({ fileKey: "image/upload/medusa/abc_photo.png" })).toEqual(png);

		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("missing", { status: 404 })));
		await expect(service.getAsBuffer({ fileKey: "image/upload/medusa/gone.png" })).rejects.toThrow(/HTTP 404/);
	});
});
