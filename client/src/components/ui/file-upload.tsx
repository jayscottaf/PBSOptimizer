import { useState, useRef } from 'react';
import { Button } from './button';
import { CloudUpload } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { api } from '@/lib/api';

interface UploadResult {
  bidPackage?: {
    id: number;
    month: string;
    year: number;
  };
  /** Trips the parser could not read cleanly (see pairing-parse-checks). */
  parseReport?: {
    pairingsParsed: number;
    warnings: Array<{ pairingNumber: string; message: string }>;
  };
  /** Saved trips and calendar entries moved from an earlier copy. */
  savedTripsMove?: {
    favorites: number;
    calendar: number;
    unmatched: number;
  };
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** What happened to saved work on earlier copies of this bid month. */
export function savedWorkSummary(move: UploadResult['savedTripsMove']): string {
  if (!move || move.favorites + move.calendar + move.unmatched === 0)
    return 'Earlier versions and their saved work are preserved.';
  const moved = [
    move.favorites ? plural(move.favorites, 'saved trip', 'saved trips') : '',
    move.calendar
      ? plural(move.calendar, 'calendar entry', 'calendar entries')
      : '',
  ].filter(Boolean);
  const parts = [];
  if (moved.length) parts.push(`Moved ${moved.join(' and ')} to this copy.`);
  if (move.unmatched)
    parts.push(
      `${plural(move.unmatched, 'item has', 'items have')} no matching trip and stayed on the earlier copy.`
    );
  return parts.join(' ');
}

interface FileUploadProps {
  onUpload: (file: File, result?: UploadResult) => void;
}

export function FileUpload({ onUpload }: FileUploadProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);

    const files = e.dataTransfer.files;
    if (files.length > 0) {
      handleFile(files[0]);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      handleFile(files[0]);
    }
  };

  const handleFile = async (file: File) => {
    if (file.type !== 'application/pdf' && file.type !== 'text/plain') {
      toast({
        title: 'Invalid file type',
        description: 'Please upload a PDF or TXT file.',
        variant: 'destructive',
      });
      return;
    }

    setIsUploading(true);

    try {
      // Sentinel placeholders. The server's PDF parser overwrites month/year/
      // base/aircraft with real values extracted from the PDF — these are only
      // here to satisfy NOT NULL on initial INSERT, and chosen to not collide
      // with any real bid package so post-parsing dedup doesn't false-match.
      const result = await api.uploadBidPackage(file, {
        name: file.name,
        month: 'Pending',
        year: 1970,
        base: 'PENDING',
        aircraft: 'PENDING',
      });

      const warnings: NonNullable<UploadResult['parseReport']>['warnings'] =
        (result as UploadResult)?.parseReport?.warnings ?? [];
      const tripsToReview = new Set(warnings.map(w => w.pairingNumber));
      if (warnings.length > 0) {
        // Stays until dismissed: these trips were stored without guessing,
        // so the pilot needs to know which ones to check against the PDF.
        toast({
          title: `Uploaded — ${tripsToReview.size} ${tripsToReview.size === 1 ? 'trip needs' : 'trips need'} review`,
          description: (
            <div className="space-y-1 text-xs">
              {warnings.slice(0, 4).map((w, i) => (
                <p key={i}>
                  <span className="font-medium">#{w.pairingNumber}</span>{' '}
                  {w.message}
                </p>
              ))}
              {warnings.length > 4 && (
                <p>and {warnings.length - 4} more. Check these trips against the PDF.</p>
              )}
              <p>
                {savedWorkSummary((result as UploadResult)?.savedTripsMove)}
              </p>
            </div>
          ),
          duration: Infinity,
        });
      } else {
        toast({
          title: 'Upload successful',
          description: `Bid package processed${
            (result as UploadResult)?.parseReport
              ? `: ${(result as UploadResult).parseReport!.pairingsParsed} trips read cleanly`
              : ''
          }. ${savedWorkSummary((result as UploadResult)?.savedTripsMove)}`,
        });
      }

      // Wait a moment for processing to begin, then trigger refresh
      setTimeout(() => {
        onUpload(file, result);
      }, 1000);
    } catch (error) {
      console.error('Upload error:', error);
      toast({
        title: 'Upload failed',
        description: 'Failed to upload bid package. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsUploading(false);
    }
  };

  const openFileDialog = () => {
    fileInputRef.current?.click();
  };

  return (
    <div
      className={`border-2 border-dashed rounded-lg p-6 text-center transition-colors cursor-pointer ${
        isDragging
          ? 'border-blue-500 bg-blue-50'
          : 'border-gray-300 hover:border-blue-500'
      } ${isUploading ? 'opacity-50 pointer-events-none' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={openFileDialog}
    >
      <CloudUpload className="mx-auto h-8 w-8 text-gray-400 mb-2" />
      <p className="text-sm text-gray-600 mb-2">
        {isUploading
          ? 'Uploading...'
          : 'Drop PDF or TXT file here or click to browse'}
      </p>
      <Button
        variant="link"
        className="text-blue-600 hover:text-blue-700 font-medium p-0"
        disabled={isUploading}
      >
        Select File
      </Button>
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.txt"
        onChange={handleFileSelect}
        className="hidden"
      />
    </div>
  );
}
