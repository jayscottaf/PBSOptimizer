import { useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  newestPackageForCategory,
  periodKey,
  SENIORITY_PUBLISHED_DAY,
  shouldAskForSeniority,
  snoozeUntil,
} from '@/lib/seniority-check';

const CONFIRMED_KEY = 'pbs.seniorityConfirmedFor';
const SNOOZE_KEY = 'pbs.seniorityCheckSnoozedUntil';

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the prompt simply comes back next time.
  }
};

interface Props {
  user?: {
    seniorityNumber: number;
    base: string;
    aircraft: string;
    position?: string;
    name?: string;
  };
  /** Profile seat, used when the user record doesn't carry one. */
  fallbackPosition?: string;
  bidPackages: Array<{
    month: string;
    year: number;
    status: string;
    base: string;
    aircraft: string;
  }>;
  onSaved: (user: unknown) => void;
}

/**
 * When a bid package for a new month is loaded, ask the pilot for this
 * month's seniority number: it changes monthly, and everything personal
 * (hold odds, "Add my line") keys off it.
 */
export function SeniorityCheckDialog({
  user,
  fallbackPosition,
  bidPackages,
  onSaved,
}: Props) {
  const { toast } = useToast();
  const newest = useMemo(
    () => (user ? newestPackageForCategory(bidPackages, user) : undefined),
    [bidPackages, user]
  );
  const period = newest ? periodKey(newest) : null;
  const [handledFor, setHandledFor] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);

  const open =
    !!user &&
    !!period &&
    handledFor !== period &&
    shouldAskForSeniority({
      newestPeriod: period,
      confirmedFor: read(CONFIRMED_KEY),
      snoozedUntil: Number(read(SNOOZE_KEY)) || null,
      now: new Date(),
    });
  if (!open || !user || !newest || !period) return null;

  const current = user.seniorityNumber;
  const typed = Number(value);
  const valid = Number.isInteger(typed) && typed > 0;
  const beforePublished = new Date().getDate() < SENIORITY_PUBLISHED_DAY;
  const monthLabel = `${newest.month} ${newest.year}`;

  const confirm = () => {
    write(CONFIRMED_KEY, period);
    setHandledFor(period);
  };

  const save = async () => {
    if (!valid) return;
    if (typed === current) {
      confirm();
      return;
    }
    setSaving(true);
    try {
      const saved = await api.createOrUpdateUser({
        name: user.name,
        seniorityNumber: typed,
        position: user.position || fallbackPosition || 'B',
        base: user.base,
        aircraft: user.aircraft,
      });
      onSaved(saved);
      confirm();
      toast({
        title: 'Seniority updated',
        description: `Now ${typed} for ${monthLabel}.`,
      });
    } catch (error) {
      toast({
        title: 'Could not save your seniority',
        description: error instanceof Error ? error.message : undefined,
        variant: 'destructive',
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next) {
          write(SNOOZE_KEY, String(snoozeUntil(new Date())));
          setHandledFor(period);
        }
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>New bid month: {monthLabel}</DialogTitle>
          <DialogDescription>
            Seniority numbers change every month. Enter your current number so
            hold estimates and your line use it.
            {beforePublished
              ? ` This month's list comes out on the ${SENIORITY_PUBLISHED_DAY}th.`
              : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="seniority-check-number">Seniority number</Label>
          <Input
            id="seniority-check-number"
            value={value}
            onChange={event => setValue(event.target.value.replace(/\D/g, ''))}
            inputMode="numeric"
            autoComplete="off"
            placeholder={`Currently ${current}`}
          />
        </div>
        <DialogFooter className="flex-col gap-2 sm:flex-col sm:space-x-0">
          <Button
            className="min-h-11 w-full"
            onClick={save}
            disabled={!valid || saving}
          >
            {saving ? 'Saving…' : 'Save'}
          </Button>
          <Button
            variant="outline"
            className="min-h-11 w-full"
            onClick={confirm}
            disabled={saving}
          >
            Still {current}
          </Button>
          <Button
            variant="ghost"
            className="min-h-11 w-full"
            onClick={() => {
              write(SNOOZE_KEY, String(snoozeUntil(new Date())));
              setHandledFor(period);
            }}
            disabled={saving}
          >
            {beforePublished
              ? `Remind me on the ${SENIORITY_PUBLISHED_DAY}th`
              : 'Remind me tomorrow'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
