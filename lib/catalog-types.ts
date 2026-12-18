export interface CatalogMovie {
  id: string;
  title: string;
  rawName: string;
  /** Null/undefined means the snapshot did not provide a trustworthy year. */
  year?: number | null;
  quality: string;
  serverUrl: string;
  sourceServer: string;
  category: string;
  poster: string;
  backdrop?: string;
  overview?: string;
  rating?: number;
  modifiedDate: string;
  videoUrl?: string;
  videoFileName?: string;
  videoFileSize?: string;
}
