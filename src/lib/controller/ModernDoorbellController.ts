import type { ModernCameraControllerOptions } from '../camera/modern/ModernCameraOptions.js'
import type { ControllerServiceMap } from './Controller.js'
import type { DoorbellOptions } from './DoorbellController.js'

import { Characteristic } from '../Characteristic.js'
import { Service } from '../Service.js'
import { ModernCameraController } from './ModernCameraController.js'

/**
 * A modern camera with a doorbell, using the same Doorbell service and event as {@link DoorbellController}.
 *
 * @group Doorbell
 */
export class ModernDoorbellController extends ModernCameraController {
  private doorbellService?: Service
  private readonly doorbellOptions: DoorbellOptions

  constructor(options: ModernCameraControllerOptions & DoorbellOptions) {
    super(options)
    this.doorbellOptions = { name: options.name, externalDoorbellService: options.externalDoorbellService }
  }

  protected override prepareDoorbellService(map: ControllerServiceMap): void {
    if (this.doorbellOptions.externalDoorbellService) {
      this.doorbellService = this.doorbellOptions.externalDoorbellService
      delete map.doorbell
    } else {
      this.doorbellService = map.doorbell ?? (map.doorbell = new Service.Doorbell(this.doorbellOptions.name ?? '', ''))
    }
    this.doorbellService.setPrimaryService()
  }

  /**
   * @private
   */
  override configureServices(): void {
    super.configureServices()
    this.doorbellService!.getCharacteristic(Characteristic.ProgrammableSwitchEvent).onGet(() => null)
  }

  /**
   * Call this method to signal a doorbell button press.
   */
  ringDoorbell(): void {
    this.doorbellService!.updateCharacteristic(Characteristic.ProgrammableSwitchEvent, Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS)
  }

  /**
   * @private
   */
  override handleControllerRemoved(): void {
    // a supplied service is the caller's, so its handler and primary state are left as they are
    if (!this.doorbellOptions.externalDoorbellService) {
      this.doorbellService?.getCharacteristic(Characteristic.ProgrammableSwitchEvent).removeOnGet()
    }
    super.handleControllerRemoved()
    this.doorbellService = undefined
  }
}
