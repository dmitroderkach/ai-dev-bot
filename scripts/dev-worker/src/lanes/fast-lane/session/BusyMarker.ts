import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { BUSY_KEY, busyMarkerAction } from '../../../utils/fast-lane/FastLaneInvocations';
import { FastLaneState } from './FastLaneState';

/**
 * The busy marker (fast-lane/busy.json) in line with the lane's state: dev-bot routes the owner's next messages here
 * while it is fresh, so they keep their order with what this lane hands over. Best effort: a failed write only means
 * dev-bot routes as if the fast lane were idle.
 */
@injectable()
export class BusyMarker {
  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(BestEffort) private readonly bestEffort: BestEffort
  ) {}

  public async sync(busy: boolean): Promise<void> {
    const action = busyMarkerAction({ busy, markedAt: this.state.busyMarkedAt });
    if (action === 'put') {
      await this.bestEffort.run(
        { reason: 'busy marker', service: 'S3', operation: 'putObject' },
        async () => {
          const now = new Date().toISOString();
          await this.store.put(BUSY_KEY, JSON.stringify({ since: now, updatedAt: now }));
          this.state.busyMarkedAt = Date.now();
        }
      );
    } else if (action === 'delete') {
      this.state.busyMarkedAt = null;
      await this.bestEffort.run(
        { reason: 'busy marker', service: 'S3', operation: 'deleteObject' },
        () => this.store.delete(BUSY_KEY)
      );
    }
  }
}
