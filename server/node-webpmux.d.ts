declare module 'node-webpmux' {
  class WebpImage {
    readonly width: number;
    readonly height: number;
    exif: Buffer | null;
    load(file: string | Buffer): Promise<void>;
    save(path: string | null): Promise<Buffer>;
  }

  const webp: {
    Image: typeof WebpImage;
  };

  export default webp;
}

declare module 'instagram-url-direct' {
  export interface InstagramMediaDetail {
    type: 'video' | 'image';
    dimensions?: {
      height: string;
      width: string;
    };
    video_view_count?: number;
    url: string;
    thumbnail?: string;
  }

  export interface InstagramGetUrlResult {
    results_number: number;
    post_info?: {
      owner_username?: string;
      owner_fullname?: string;
      is_verified?: boolean;
      is_private?: boolean;
      likes?: number;
      is_ad?: boolean;
    };
    url_list: string[];
    media_details?: InstagramMediaDetail[];
  }

  export function instagramGetUrl(url: string): Promise<InstagramGetUrlResult>;
}
