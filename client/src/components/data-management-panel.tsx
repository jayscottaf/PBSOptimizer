import { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import {
  Database,
  Package,
  FileText,
  CheckCircle,
  AlertCircle,
  Loader2,
  FileStack,
  ChevronDown,
  Trash2,
  RefreshCw,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/hooks/use-toast';
import { parseAircraftCode } from '@shared/aircraft';
import { byPeriodNewestFirst } from '@shared/months';

interface UploadedReport {
  month: string;
  year: number;
  base: string;
  aircraft: string;
  count: number;
  uploadedAt: string;
}

interface PositionInfo {
  position: string;
  count: number;
  linkedCount: number;
}

interface BidPackageInfo {
  id: number;
  month: string;
  year: number;
  base: string;
  aircraft: string;
  status: string;
  uploadedAt: string;
  isCurrent: boolean;
  hasReasonsReport: boolean;
  reasonsReportCount: number;
  linkedRecords: number;
  pairingCount: number;
  positions: PositionInfo[];
  /** A newer upload of the same bid month that replaces this copy. */
  replacedBy?: number | null;
  /** Saved trips and calendar entries still on this copy's trips. */
  savedCount?: number;
}

interface UnlinkedMonth {
  month: string;
  year: number;
  count: number;
}

interface DataHealthResponse {
  bidPackages: {
    total: number;
    current: string | null;
    statusCounts?: Record<string, number>;
    list: BidPackageInfo[];
  };
  historicalRecords: {
    total: number;
    linkedToBidPackage: number;
    unlinked: number;
    unlinkedMonths: UnlinkedMonth[];
  };
}

interface DataManagementPanelProps {
  currentBidPackageId: number | undefined;
  onSelectPackage: (id: number) => void;
}

export function DataManagementPanel({
  currentBidPackageId,
  onSelectPackage,
}: DataManagementPanelProps) {
  const [expandedPackages, setExpandedPackages] = useState<Set<number>>(
    new Set()
  );
  const [showAllPackages, setShowAllPackages] = useState(false);
  const [showAllReports, setShowAllReports] = useState(false);
  const queryClient = useQueryClient();

  const deletePackageMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await fetch(`/api/bid-packages/${id}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to delete bid package');
      }
      return response.json() as Promise<{ deleted: number; label: string }>;
    },
    onSuccess: result => {
      toast({
        title: 'Bid package deleted',
        description: `${result.label} and its pairings were removed.`,
      });
      queryClient.invalidateQueries({ queryKey: ['data-health'] });
      queryClient.invalidateQueries({ queryKey: ['bidPackages'] });
    },
    onError: (error: Error) => {
      toast({
        title: 'Delete failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  // Re-read stored trips with the current parser (fixes trips an older
  // version read wrongly, without re-uploading).
  const rereadMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/bid-packages/reread', {
        method: 'POST',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || 'Could not re-read the trips');
      }
      return response.json() as Promise<{
        checked: number;
        updated: number;
        skipped: number;
        packages: Array<{
          month: string;
          year: number;
          base: string;
          aircraft: string;
          updated: number;
        }>;
      }>;
    },
    onSuccess: result => {
      const fixed = result.packages.filter(pkg => pkg.updated > 0);
      toast({
        title:
          result.updated > 0
            ? `Fixed ${result.updated} trip${result.updated === 1 ? '' : 's'}`
            : 'All trips already read correctly',
        description:
          fixed.length > 0
            ? `${fixed
                .map(
                  pkg =>
                    `${pkg.month} ${pkg.year} ${pkg.base} ${pkg.aircraft}: ${pkg.updated}`
                )
                .join(' · ')}. Saved trips and calendar entries stay attached.`
            : `Checked ${result.checked} trips.`,
      });
      // Every view of the trips (list, details, calendar) should refetch.
      queryClient.invalidateQueries();
    },
    onError: (error: Error) => {
      toast({
        title: 'Re-read failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  // Delete every copy a newer upload of the same month replaces.
  const deleteOldCopiesMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      let deleted = 0;
      for (const id of ids) {
        const response = await fetch(`/api/bid-packages/${id}`, {
          method: 'DELETE',
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(
            `${body.error || 'Could not delete an old copy'} (${deleted} of ${ids.length} deleted)`
          );
        }
        deleted++;
      }
      return deleted;
    },
    onSuccess: deleted => {
      toast({
        title: `Deleted ${deleted} old cop${deleted === 1 ? 'y' : 'ies'}`,
        description: 'The newest upload of each month is kept.',
      });
      queryClient.invalidateQueries({ queryKey: ['data-health'] });
      queryClient.invalidateQueries({ queryKey: ['bidPackages'] });
    },
    onError: (error: Error) => {
      toast({
        title: 'Delete stopped',
        description: error.message,
        variant: 'destructive',
      });
      queryClient.invalidateQueries({ queryKey: ['data-health'] });
      queryClient.invalidateQueries({ queryKey: ['bidPackages'] });
    },
  });

  const confirmDeleteOldCopies = (copies: BidPackageInfo[]) => {
    const saved = copies.reduce((sum, pkg) => sum + (pkg.savedCount ?? 0), 0);
    const ok = window.confirm(
      `Delete ${copies.length} older cop${copies.length === 1 ? 'y' : 'ies'} of months you uploaded again?\n\n${copies
        .map(pkg => `• ${pkg.month} ${pkg.year} · ${pkg.base} ${pkg.aircraft}`)
        .join('\n')}\n\n${
        saved > 0
          ? `${saved} saved trip${saved === 1 ? '' : 's'} or calendar entr${saved === 1 ? 'y is' : 'ies are'} still on ${copies.length === 1 ? 'it' : 'them'} (no matching trip in the newer copy) and will be removed too.`
          : 'Nothing you saved is on them.'
      } This cannot be undone.`
    );
    if (ok) deleteOldCopiesMutation.mutate(copies.map(pkg => pkg.id));
  };

  const confirmDelete = (pkg: BidPackageInfo) => {
    const ok = window.confirm(
      `Delete ${pkg.month} ${pkg.year} · ${pkg.base} ${pkg.aircraft} (${pkg.pairingCount} pairings)?\n\nThis also removes favorites and calendar entries tied to its pairings. This cannot be undone.`
    );
    if (ok) deletePackageMutation.mutate(pkg.id);
  };

  const { data, isLoading, error } = useQuery<DataHealthResponse>({
    queryKey: ['data-health'],
    queryFn: async () => {
      const response = await fetch('/api/data-health');
      if (!response.ok) {
        throw new Error('Failed to fetch data health');
      }
      return response.json();
    },
    staleTime: 10 * 1000,
    refetchInterval: query => {
      const data = query.state.data;
      const hasProcessing = data?.bidPackages?.list?.some(
        pkg => pkg.status === 'processing'
      );
      return hasProcessing ? 3000 : false;
    },
  });

  const { data: reasonsReports = [], isLoading: isLoadingReports } = useQuery<
    UploadedReport[]
  >({
    queryKey: ['reasons-reports'],
    queryFn: async () => {
      const response = await fetch('/api/reasons-reports');
      if (!response.ok) {
        throw new Error('Failed to fetch reasons reports');
      }
      return response.json();
    },
    staleTime: 30 * 1000,
  });

  if (isLoading) {
    return (
      <Card>
        <CardContent className="flex items-center justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
          <span className="ml-2 text-gray-500">Loading data...</span>
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card>
        <CardContent className="py-8">
          <div className="text-center text-red-500">
            <AlertCircle className="h-8 w-8 mx-auto mb-2" />
            <p>{error instanceof Error ? error.message : 'Unknown error'}</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (!data) {
    return null;
  }

  const { bidPackages, historicalRecords } = data;

  // Home and the sidebar own the saved selection. Upload order is not the
  // current workspace once the pilot has explicitly chosen a package.
  const currentPackage = bidPackages.list.find(
    pkg => pkg.id === currentBidPackageId
  );
  const otherPackages = bidPackages.list.filter(
    pkg => pkg.id !== currentBidPackageId
  );
  const statusCounts = bidPackages.statusCounts || {};
  const problemPackages = bidPackages.list.filter(
    pkg =>
      pkg.status === 'failed' ||
      pkg.status === 'processing' ||
      (pkg.status === 'completed' && pkg.pairingCount === 0)
  );
  const statusText = Object.entries(statusCounts)
    .map(([status, count]) => `${count} ${status}`)
    .join(', ');

  // Normalize month format: "January" or "JAN" -> "JAN"
  const normalizeMonth = (month: string): string => {
    const upper = month.toUpperCase();
    const monthMap: Record<string, string> = {
      JANUARY: 'JAN',
      FEBRUARY: 'FEB',
      MARCH: 'MAR',
      APRIL: 'APR',
      MAY: 'MAY',
      JUNE: 'JUN',
      JULY: 'JUL',
      AUGUST: 'AUG',
      SEPTEMBER: 'SEP',
      OCTOBER: 'OCT',
      NOVEMBER: 'NOV',
      DECEMBER: 'DEC',
    };
    return monthMap[upper] || upper.substring(0, 3);
  };

  // Check if a reasons report has a matching bid package
  // Reports and packages spell fleets differently ("220-B" vs "220"), so
  // categories compare on base + fleet type.
  const sameCategory = (
    a: { base: string; aircraft: string },
    b: { base: string; aircraft: string }
  ) =>
    a.base.toUpperCase() === b.base.toUpperCase() &&
    parseAircraftCode(a.aircraft).baseType ===
      parseAircraftCode(b.aircraft).baseType;

  const hasMatchingBidPackage = (report: UploadedReport) => {
    return bidPackages.list.some(
      pkg =>
        normalizeMonth(pkg.month) === normalizeMonth(report.month) &&
        pkg.year === report.year &&
        sameCategory(pkg, report)
    );
  };

  // Newest report in the current package's category first, then the rest of
  // that category, then other categories — each newest first.
  const orderedReports = [...reasonsReports].sort(byPeriodNewestFirst);
  const reports = currentPackage
    ? [
        ...orderedReports.filter(r => sameCategory(r, currentPackage)),
        ...orderedReports.filter(r => !sameCategory(r, currentPackage)),
      ]
    : orderedReports;

  const togglePackage = (id: number) => {
    const newExpanded = new Set(expandedPackages);
    if (newExpanded.has(id)) {
      newExpanded.delete(id);
    } else {
      newExpanded.add(id);
    }
    setExpandedPackages(newExpanded);
  };

  return (
    <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-2">
      {/* Summary Stats */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-lg flex items-center gap-2">
            <Database className="h-5 w-5" />
            Data Overview
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div className="bg-blue-50 dark:bg-blue-900/20 rounded-lg p-3">
              <div className="text-blue-600 dark:text-blue-400 font-medium">
                Bid Packages
              </div>
              <div className="text-2xl font-bold text-blue-700 dark:text-blue-300">
                {bidPackages.total}
              </div>
              {statusText && (
                <div className="text-xs text-blue-600 dark:text-blue-400">
                  {statusText}
                </div>
              )}
            </div>
            <div className="bg-green-50 dark:bg-green-900/20 rounded-lg p-3">
              <div className="text-green-600 dark:text-green-400 font-medium">
                Historical Records
              </div>
              <div className="text-2xl font-bold text-green-700 dark:text-green-300">
                {historicalRecords.total}
              </div>
              <div className="text-xs text-green-600 dark:text-green-400">
                {historicalRecords.linkedToBidPackage} linked
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {problemPackages.length > 0 && (
        <Card className="border-amber-200 dark:border-amber-800">
          <CardContent className="py-3">
            <div className="flex items-start gap-2 text-amber-700 dark:text-amber-300">
              <AlertCircle className="h-4 w-4 mt-0.5" />
              <div className="text-sm">
                <div className="font-medium">
                  Data diagnostics need attention
                </div>
                <div className="text-xs mt-1">
                  {problemPackages.length} package
                  {problemPackages.length > 1 ? 's' : ''} are failed,
                  processing, or completed with no pairings.
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Bid Packages */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-lg flex items-center gap-2">
            <Package className="h-5 w-5" />
            Uploaded Bid Packages
          </CardTitle>
        </CardHeader>
        <CardContent>
          {bidPackages.list.length === 0 ? (
            <p className="text-gray-500 text-center py-4">
              No bid packages uploaded yet
            </p>
          ) : (
            <div className="space-y-2">
              {/* Current Package - Always Expanded */}
              {currentPackage && (
                <div
                  data-testid={`package-row-${currentPackage.id}`}
                  className="rounded-lg border bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800"
                >
                  <div className="flex items-center justify-between p-3">
                    <div className="flex items-center gap-3">
                      <Package className="h-4 w-4 text-blue-500" />
                      <div>
                        <div className="font-medium flex items-center gap-2">
                          {currentPackage.month} {currentPackage.year}
                          <Badge
                            variant="default"
                            className="text-xs bg-blue-500"
                          >
                            Current
                          </Badge>
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {currentPackage.base} {currentPackage.aircraft} |{' '}
                          {currentPackage.pairingCount} pairings
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {currentPackage.hasReasonsReport ? (
                        <div className="flex items-center gap-1 text-green-600 dark:text-green-400">
                          <CheckCircle className="h-4 w-4" />
                          <span className="text-xs">
                            {currentPackage.reasonsReportCount} awards
                          </span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                          <AlertCircle className="h-4 w-4" />
                          <span className="text-xs">No awards data</span>
                        </div>
                      )}
                      <Badge
                        variant={
                          currentPackage.status === 'completed'
                            ? 'outline'
                            : 'secondary'
                        }
                        className={`text-xs ${currentPackage.status === 'processing' ? 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300 animate-pulse' : ''}`}
                      >
                        {currentPackage.status === 'processing' && (
                          <Loader2 className="h-3 w-3 mr-1 animate-spin inline" />
                        )}
                        {currentPackage.status}
                      </Badge>
                    </div>
                  </div>

                  {currentPackage.status === 'completed' &&
                    currentPackage.pairingCount === 0 && (
                      <div className="px-3 pb-3 text-xs text-red-600 dark:text-red-400">
                        Completed package has no pairings. Re-upload or inspect
                        parser logs.
                      </div>
                    )}

                  {/* Position breakdown for current */}
                  {currentPackage.positions.length > 0 && (
                    <div className="px-3 pb-3 flex gap-1 flex-wrap">
                      {currentPackage.positions.map((pos, idx) => (
                        <Badge
                          key={idx}
                          variant="outline"
                          className="text-xs bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300"
                        >
                          {pos.position}: {pos.count}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Other Packages - Collapsible */}
              {otherPackages.length > 0 && (
                <>
                  <button
                    onClick={() => setShowAllPackages(!showAllPackages)}
                    className="w-full flex items-center justify-between p-2 text-sm text-muted-foreground hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
                  >
                    <span>
                      {otherPackages.length} other package
                      {otherPackages.length > 1 ? 's' : ''}
                    </span>
                    <ChevronDown
                      className={`h-4 w-4 transition-transform ${showAllPackages ? 'rotate-180' : ''}`}
                    />
                  </button>

                  {showAllPackages && (
                    <div className="space-y-2 pl-2 border-l-2 border-border">
                      {otherPackages.map(pkg => (
                        <div
                          key={pkg.id}
                          data-testid={`package-row-${pkg.id}`}
                          className="rounded-lg border bg-muted border-border"
                        >
                          <div className="flex flex-wrap items-center gap-2 p-3">
                            <button
                              onClick={() => togglePackage(pkg.id)}
                              aria-expanded={expandedPackages.has(pkg.id)}
                              className="min-w-0 flex-1 flex items-center justify-between gap-3 text-left"
                            >
                              <div className="flex items-center gap-3">
                                <Package className="h-4 w-4 text-gray-400" />
                                <div>
                                  <div className="font-medium">
                                    {pkg.month} {pkg.year}
                                  </div>
                                  <div className="text-xs text-muted-foreground">
                                    {pkg.base} {pkg.aircraft} |{' '}
                                    {pkg.pairingCount} pairings
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-2">
                                {pkg.hasReasonsReport ? (
                                  <div className="flex items-center gap-1 text-green-600 dark:text-green-400">
                                    <CheckCircle className="h-4 w-4" />
                                    <span className="text-xs">
                                      {pkg.reasonsReportCount} awards
                                    </span>
                                  </div>
                                ) : (
                                  <AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                                )}
                                {pkg.replacedBy ? (
                                  <Badge
                                    variant="secondary"
                                    className="text-xs"
                                    title="You uploaded this month again; the newer copy is used"
                                  >
                                    Replaced
                                  </Badge>
                                ) : (
                                  <Badge
                                    variant={
                                      pkg.status === 'completed'
                                        ? 'outline'
                                        : 'secondary'
                                    }
                                    className={`text-xs ${pkg.status === 'failed' ? 'border-red-300 text-red-700 dark:text-red-300' : ''}`}
                                  >
                                    {pkg.status}
                                  </Badge>
                                )}
                                <ChevronDown
                                  className={`h-4 w-4 transition-transform ${expandedPackages.has(pkg.id) ? 'rotate-180' : ''}`}
                                />
                              </div>
                            </button>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={
                                pkg.status !== 'completed' ||
                                pkg.pairingCount === 0 ||
                                !!pkg.replacedBy
                              }
                              title={
                                pkg.replacedBy
                                  ? 'A newer upload of this month replaces this copy'
                                  : undefined
                              }
                              aria-label={`Make ${pkg.month} ${pkg.year} · ${pkg.base} ${pkg.aircraft} current`}
                              data-testid={`select-package-${pkg.id}`}
                              onClick={() => {
                                onSelectPackage(pkg.id);
                                toast({
                                  title: 'Current package updated',
                                  description: `${pkg.month} ${pkg.year} · ${pkg.base} ${pkg.aircraft} is now your active bid package.`,
                                });
                              }}
                            >
                              Make current
                            </Button>
                          </div>

                          {expandedPackages.has(pkg.id) && (
                            <div className="px-3 pb-3 space-y-2">
                              {pkg.positions.length > 0 && (
                                <div className="flex gap-1 flex-wrap">
                                  {pkg.positions.map((pos, idx) => (
                                    <Badge
                                      key={idx}
                                      variant="outline"
                                      className="text-xs bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300"
                                    >
                                      {pos.position}: {pos.count}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 gap-1.5 text-xs text-destructive hover:text-destructive"
                                disabled={deletePackageMutation.isPending}
                                onClick={() => confirmDelete(pkg)}
                                data-testid={`delete-package-${pkg.id}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {deletePackageMutation.isPending &&
                                deletePackageMutation.variables === pkg.id
                                  ? 'Deleting…'
                                  : 'Delete package'}
                              </Button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {(() => {
            const oldCopies = bidPackages.list.filter(pkg => pkg.replacedBy);
            if (oldCopies.length === 0) return null;
            return (
              <div className="mt-4 flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs text-muted-foreground">
                  {oldCopies.length} older cop
                  {oldCopies.length === 1 ? 'y' : 'ies'} of months you uploaded
                  again. The newest upload is used; saved trips move to it when
                  they match.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0 gap-1.5 sm:min-h-9"
                  onClick={() => confirmDeleteOldCopies(oldCopies)}
                  disabled={deleteOldCopiesMutation.isPending}
                >
                  <Trash2 className="h-4 w-4" />
                  {deleteOldCopiesMutation.isPending
                    ? 'Deleting…'
                    : `Delete old copies (${oldCopies.length})`}
                </Button>
              </div>
            );
          })()}
          {bidPackages.list.length > 0 && (
            <div className="mt-4 flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs text-muted-foreground">
                Fix trips read by an older version of the app (for example a
                missing deadhead or layover) without uploading again. Saved
                trips and calendar entries stay attached.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="min-h-11 shrink-0 gap-1.5 sm:min-h-9"
                onClick={() => rereadMutation.mutate()}
                disabled={rereadMutation.isPending}
              >
                <RefreshCw
                  className={`h-4 w-4 ${rereadMutation.isPending ? 'animate-spin' : ''}`}
                />
                {rereadMutation.isPending ? 'Re-reading…' : 'Re-read trips'}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Reasons Reports */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-lg flex items-center gap-2">
            <FileStack className="h-5 w-5" />
            Uploaded Reasons Reports
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isLoadingReports ? (
            <div className="flex items-center justify-center py-4">
              <Loader2 className="h-5 w-5 animate-spin text-gray-400" />
              <span className="ml-2 text-gray-500 text-sm">
                Loading reports...
              </span>
            </div>
          ) : reasonsReports.length === 0 ? (
            <p className="text-gray-500 text-center py-4">
              No reasons reports uploaded yet
            </p>
          ) : (
            <div className="space-y-2">
              {/* Show first report always */}
              {reports.slice(0, 1).map((report, idx) => {
                const isLinked = hasMatchingBidPackage(report);
                return (
                  <div
                    key={idx}
                    className={`flex items-center justify-between p-3 rounded-lg border ${
                      isLinked
                        ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                        : 'bg-muted border-border'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <FileText
                        className={`h-4 w-4 ${isLinked ? 'text-green-500' : 'text-gray-400'}`}
                      />
                      <div>
                        <div className="font-medium">
                          {report.month} {report.year}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {report.base} {report.aircraft}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {isLinked ? (
                        <div className="flex items-center gap-1 text-green-600 dark:text-green-400">
                          <CheckCircle className="h-4 w-4" />
                          <span className="text-xs">Has package</span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                          <AlertCircle className="h-4 w-4" />
                          <span className="text-xs">Missing package</span>
                        </div>
                      )}
                      <Badge variant="outline" className="text-xs">
                        {report.count} awards
                      </Badge>
                    </div>
                  </div>
                );
              })}

              {/* Other reports - Collapsible */}
              {reports.length > 1 && (
                <>
                  <button
                    onClick={() => setShowAllReports(!showAllReports)}
                    className="w-full flex items-center justify-between p-2 text-sm text-muted-foreground hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
                  >
                    <span>
                      {reports.length - 1} other report
                      {reports.length > 2 ? 's' : ''}
                    </span>
                    <ChevronDown
                      className={`h-4 w-4 transition-transform ${showAllReports ? 'rotate-180' : ''}`}
                    />
                  </button>

                  {showAllReports && (
                    <div className="space-y-2 pl-2 border-l-2 border-border">
                      {reports.slice(1).map((report, idx) => {
                        const isLinked = hasMatchingBidPackage(report);
                        return (
                          <div
                            key={idx + 1}
                            className={`flex items-center justify-between p-3 rounded-lg border ${
                              isLinked
                                ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                                : 'bg-muted border-border'
                            }`}
                          >
                            <div className="flex items-center gap-3">
                              <FileText
                                className={`h-4 w-4 ${isLinked ? 'text-green-500' : 'text-gray-400'}`}
                              />
                              <div>
                                <div className="font-medium">
                                  {report.month} {report.year}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  {report.base} {report.aircraft}
                                </div>
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              {isLinked ? (
                                <CheckCircle className="h-4 w-4 text-green-600 dark:text-green-400" />
                              ) : (
                                <AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                              )}
                              <Badge variant="outline" className="text-xs">
                                {report.count} awards
                              </Badge>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {historicalRecords.unlinked > 0 && (
        <Card className="border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20">
          <CardContent className="py-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-medium text-amber-800 dark:text-amber-300">
                  {historicalRecords.unlinked} historical records without bid
                  package data
                </p>
                {historicalRecords.unlinkedMonths &&
                  historicalRecords.unlinkedMonths.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      <span className="text-sm text-amber-700 dark:text-amber-400">
                        Missing:
                      </span>
                      {historicalRecords.unlinkedMonths.map((m, idx) => (
                        <Badge
                          key={idx}
                          variant="outline"
                          className="text-xs bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-700"
                        >
                          {m.month} {m.year} ({m.count})
                        </Badge>
                      ))}
                    </div>
                  )}
                <p className="text-sm text-amber-700 dark:text-amber-400 mt-2">
                  Upload the corresponding bid packages for these months to
                  enable accurate fingerprint matching.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
