import { CollectionRepository } from '../../utils/store.js';
import { AppointmentModel } from './models/appointments.model.js';

export const AppointmentRepository = new CollectionRepository('appointments', AppointmentModel);
