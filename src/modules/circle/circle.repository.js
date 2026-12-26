import { CollectionRepository } from '../../utils/store.js';
import { CircleGroupModel, CircleLinkModel } from './circle.model.js';

export const CircleLinkRepository = new CollectionRepository('circleLinks', CircleLinkModel);
export const CircleGroupRepository = new CollectionRepository('circleGroups', CircleGroupModel);
